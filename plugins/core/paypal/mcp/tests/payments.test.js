/**
 * PayPal contract tools against a mocked API (no real account).
 */
import { createRequire } from "node:module";
import { describe, it, expect, beforeEach, afterEach } from "vitest";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch } = require("./harness");
const { registerPaymentTools } = require("../tools/payments");
const { resetTokenCache } = require("../lib/client");
const { matchesOrderNumber, idKind, normalizeCapture } = require("../lib/payments");
const { assertPaymentShape } = require("@hay/plugin-sdk/payment-provider");
const F = require("./fixtures");

const CAPTURE_PATH = `/v2/payments/captures/${F.CAPTURE_ID}`;
const ORDER_PATH = `/v2/checkout/orders/${F.ORDER_ID}`;
const noDisputes = { path: "/v1/customer/disputes", reply: () => ({ items: [] }) };

let server;
const saved = {};

beforeEach(() => {
  for (const k of ["PAYPAL_CLIENT_ID", "PAYPAL_CLIENT_SECRET", "PAYPAL_SANDBOX"]) saved[k] = process.env[k];
  process.env.PAYPAL_CLIENT_ID = "client-id-test";
  process.env.PAYPAL_CLIENT_SECRET = "client-secret-test";
  process.env.PAYPAL_SANDBOX = "false";
  resetTokenCache();
  server = createFakeServer();
  registerPaymentTools(server);
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

describe("client auth", () => {
  it("exchanges client credentials once (Basic auth) and sends the bearer token", async () => {
    const { calls } = mockFetch([
      { path: CAPTURE_PATH, reply: () => F.capture() },
      { path: ORDER_PATH, reply: () => F.order() },
      noDisputes,
    ]);
    await server.call("paypal_get_payment", { payment_id: F.CAPTURE_ID });
    await server.call("paypal_get_payment", { payment_id: F.CAPTURE_ID });
    const tokenCalls = calls.filter((c) => c.path === "/v1/oauth2/token");
    expect(tokenCalls).toHaveLength(1);
    expect(tokenCalls[0].url.host).toBe("api-m.paypal.com");
    expect(tokenCalls[0].init.headers.Authorization).toBe(
      `Basic ${Buffer.from("client-id-test:client-secret-test").toString("base64")}`,
    );
    expect(tokenCalls[0].body).toBe("grant_type=client_credentials");
    const api = calls.find((c) => c.path === CAPTURE_PATH);
    expect(api.init.headers.Authorization).toBe("Bearer A21AA-test-token");
  });

  it("uses the sandbox host when PAYPAL_SANDBOX is true", async () => {
    process.env.PAYPAL_SANDBOX = "true";
    const { calls } = mockFetch([
      { path: CAPTURE_PATH, reply: () => F.capture() },
      { path: ORDER_PATH, reply: () => F.order() },
      noDisputes,
    ]);
    await server.call("paypal_get_payment", { payment_id: F.CAPTURE_ID });
    expect(calls.every((c) => c.url.host === "api-m.sandbox.paypal.com")).toBe(true);
  });

  it("maps rejected credentials to AUTH_FAILED", async () => {
    mockFetch([
      {
        method: "POST",
        path: "/v1/oauth2/token",
        reply: () => ({ status: 401, body: { error: "invalid_client", error_description: "Client Authentication failed" } }),
      },
    ]);
    const res = await server.call("paypal_get_payment", { payment_id: F.CAPTURE_ID });
    expect(res.error.code).toBe("AUTH_FAILED");
    expect(res.error.message).not.toContain("client-secret-test");
  });

  it("refreshes a token PayPal stopped accepting, once", async () => {
    let first = true;
    const { calls } = mockFetch([
      {
        path: CAPTURE_PATH,
        reply: () => {
          if (first) {
            first = false;
            return { status: 401, body: { error: "invalid_token" } };
          }
          return F.capture();
        },
      },
      { path: ORDER_PATH, reply: () => F.order() },
      noDisputes,
    ]);
    const res = await server.call("paypal_get_payment", { payment_id: F.CAPTURE_ID });
    expect(res.isError).toBe(false);
    expect(calls.filter((c) => c.path === "/v1/oauth2/token")).toHaveLength(2);
  });

  it("is AUTH_FAILED without credentials, before any request", async () => {
    delete process.env.PAYPAL_CLIENT_SECRET;
    const { calls } = mockFetch([]);
    const res = await server.call("paypal_get_payment", { payment_id: F.CAPTURE_ID });
    expect(res.error.code).toBe("AUTH_FAILED");
    expect(calls).toHaveLength(0);
  });
});

describe("paypal_get_payment", () => {
  it("returns the contract shape with refunds from the order", async () => {
    mockFetch([
      { path: CAPTURE_PATH, reply: () => F.capture({ status: "PARTIALLY_REFUNDED" }) },
      { path: ORDER_PATH, reply: () => F.order({ refunds: [F.refund()] }) },
      noDisputes,
    ]);
    const res = await server.call("paypal_get_payment", { payment_id: F.CAPTURE_ID.toLowerCase() });
    expect(assertPaymentShape(res.data)).toEqual([]);
    expect(res.data).toMatchObject({
      provider: "paypal",
      paymentId: F.CAPTURE_ID,
      paypalOrderId: F.ORDER_ID,
      orderReference: "WC-1042",
      status: "partially_refunded",
      method: "other",
      amount: 100,
      currency: "USD",
      refundedAmount: 20,
      refundableAmount: 80,
    });
    expect(res.data.refunds[0]).toMatchObject({ status: "succeeded", amount: 20 });
    expect(res.text).not.toContain("ana@example.com");
  });

  it("reports an open dispute as in_dispute", async () => {
    mockFetch([
      { path: CAPTURE_PATH, reply: () => F.capture() },
      { path: ORDER_PATH, reply: () => F.order() },
      { path: "/v1/customer/disputes", reply: () => ({ items: [F.dispute()] }) },
    ]);
    const res = await server.call("paypal_get_payment", { payment_id: F.CAPTURE_ID });
    expect(res.data.status).toBe("in_dispute");
    expect(res.data.refundableAmount).toBe(0);
    expect(res.data.openDisputes[0].disputeId).toBe("PP-D-27803");
  });

  it("resolves an order id to its capture; card source is method card", async () => {
    const { apiCalls } = mockFetch([
      { path: `/v2/payments/captures/${F.ORDER_ID}`, reply: () => ({ status: 404, body: { name: "RESOURCE_NOT_FOUND" } }) },
      { path: ORDER_PATH, reply: () => F.order({ source: { card: { last_digits: "1111" } } }) },
      { path: CAPTURE_PATH, reply: () => F.capture() },
      noDisputes,
    ]);
    const res = await server.call("paypal_get_payment", { payment_id: F.ORDER_ID });
    expect(res.data).toMatchObject({ paymentId: F.CAPTURE_ID, method: "card", status: "paid" });
    expect(apiCalls().map((c) => c.path)).toContain(CAPTURE_PATH);
  });

  it("reports an unpaid order as pending under its order id", async () => {
    mockFetch([
      { path: `/v2/payments/captures/${F.ORDER_ID}`, reply: () => ({ status: 404, body: {} }) },
      { path: ORDER_PATH, reply: () => F.order({ status: "PAYER_ACTION_REQUIRED", captures: [] }) },
    ]);
    const res = await server.call("paypal_get_payment", { payment_id: F.ORDER_ID });
    expect(assertPaymentShape(res.data)).toEqual([]);
    expect(res.data).toMatchObject({ paymentId: F.ORDER_ID, status: "pending", refundableAmount: 0 });
  });

  it("is NOT_FOUND with a next step when PayPal has neither", async () => {
    mockFetch([]);
    const res = await server.call("paypal_get_payment", { payment_id: "0000000000000000X" });
    expect(res.error.code).toBe("NOT_FOUND");
    expect(res.error.message).toMatch(/Transaction ID/);
  });

  it("points an invoice id to the right tool", async () => {
    const { calls } = mockFetch([]);
    const res = await server.call("paypal_get_payment", { payment_id: "INV2-Z56S-5LLA-Q52L-CPZ5" });
    expect(res.error.code).toBe("BAD_INPUT");
    expect(calls).toHaveLength(0);
  });

  it("retries a 429 and then reports RATE_LIMITED", async () => {
    const { apiCalls } = mockFetch([
      { path: CAPTURE_PATH, reply: () => ({ status: 429, body: { name: "RATE_LIMIT_REACHED" }, headers: { "Retry-After": "0" } }) },
    ]);
    const res = await server.call("paypal_get_payment", { payment_id: F.CAPTURE_ID });
    expect(res.error.code).toBe("RATE_LIMITED");
    expect(apiCalls()).toHaveLength(3);
  }, 10000);

  it("maps a 5xx on a read to PROVIDER_DOWN after retrying", async () => {
    const { apiCalls } = mockFetch([
      { path: CAPTURE_PATH, reply: () => ({ status: 503, body: { name: "INTERNAL_SERVICE_ERROR" } }) },
    ]);
    const res = await server.call("paypal_get_payment", { payment_id: F.CAPTURE_ID });
    expect(res.error.code).toBe("PROVIDER_DOWN");
    expect(apiCalls()).toHaveLength(3);
  }, 10000);
});

describe("paypal_find_payments", () => {
  const search = (rows, extra = {}) => ({
    path: "/v1/reporting/transactions",
    reply: () => ({ transaction_details: rows, total_pages: 1, ...extra }),
  });

  it("finds by store order number through Transaction Search, in 31-day windows", async () => {
    const { apiCalls } = mockFetch([
      search([F.txRow(), F.txRow({ id: "9AB12345CD6789012", invoice: "WC-2000" }), F.txRow({ id: "1RF00000000000000", value: "-20.00" })]),
      { path: CAPTURE_PATH, reply: () => F.capture() },
      { path: ORDER_PATH, reply: () => F.order() },
    ]);
    const res = await server.call("paypal_find_payments", { order_id: "#1042" });
    expect(res.data.found).toBe(true);
    expect(res.data.payments.map((p) => p.paymentId)).toEqual([F.CAPTURE_ID]);
    const searches = apiCalls().filter((c) => c.path === "/v1/reporting/transactions");
    expect(searches).toHaveLength(3); // 90 days
    for (const s of searches) {
      const span = Date.parse(s.query.get("end_date")) - Date.parse(s.query.get("start_date"));
      expect(span).toBeLessThanOrEqual(31 * 24 * 3600 * 1000);
      expect(s.query.get("start_date")).toMatch(/T\d{2}:\d{2}:\d{2}Z$/);
    }
  });

  it("refuses an email-only search for an unverified customer, without calling PayPal", async () => {
    const { calls } = mockFetch([]);
    const res = await server.call("paypal_find_payments", { email: "ana@example.com" });
    expect(res.error.code).toBe("PRECONDITION");
    expect(res.error.details.reason).toBe("IDENTITY_REQUIRED");
    expect(calls).toHaveLength(0);
  });

  it("refuses another customer's email for a verified customer", async () => {
    const { calls } = mockFetch([]);
    const res = await server.call(
      "paypal_find_payments",
      { email: "someone@else.com" },
      { trust: "verified", email: "ana@example.com" },
    );
    expect(res.error.code).toBe("PRECONDITION");
    expect(calls).toHaveLength(0);
  });

  it("finds the verified customer's own payments by email", async () => {
    mockFetch([
      search([F.txRow(), F.txRow({ id: "9AB12345CD6789012", email: "other@example.com" })]),
      { path: CAPTURE_PATH, reply: () => F.capture() },
      { path: ORDER_PATH, reply: () => F.order() },
    ]);
    const res = await server.call(
      "paypal_find_payments",
      { email: " ANA@example.com ", days: 30 },
      { trust: "verified", email: "ana@example.com" },
    );
    expect(res.data.payments).toHaveLength(1);
    expect(res.data.payments[0].paymentId).toBe(F.CAPTURE_ID);
  });

  it("returns a lookup-only payment when the capture API does not know the transaction", async () => {
    mockFetch([search([F.txRow({ id: "8XY12345CD6789012" })])]);
    const res = await server.call("paypal_find_payments", { order_id: "1042" }, { trust: "staff" });
    expect(assertPaymentShape(res.data.payments[0])).toEqual([]);
    expect(res.data.payments[0]).toMatchObject({ status: "paid", refundsKnown: false, refundableAmount: 0 });
    expect(res.data.message).toMatch(/not refunded here/);
  });

  it("looks ids up directly and skips ids PayPal does not know", async () => {
    mockFetch([
      { path: CAPTURE_PATH, reply: () => F.capture() },
      { path: ORDER_PATH, reply: () => F.order() },
    ]);
    const res = await server.call("paypal_find_payments", { payment_ids: [F.CAPTURE_ID, "wc_order_abc"] });
    expect(res.data.payments.map((p) => p.paymentId)).toEqual([F.CAPTURE_ID]);
  });

  it("says when nothing matched, mentioning the 3-hour delay", async () => {
    mockFetch([search([])]);
    const res = await server.call("paypal_find_payments", { order_id: "999" });
    expect(res.data.found).toBe(false);
    expect(res.data.message).toMatch(/3 hours/);
  });

  it("explains a 403 from Transaction Search (feature not enabled on the app)", async () => {
    mockFetch([{ path: "/v1/reporting/transactions", reply: () => ({ status: 403, body: { name: "NOT_AUTHORIZED" } }) }]);
    const res = await server.call("paypal_find_payments", { order_id: "1042" });
    expect(res.error.code).toBe("SCOPE_MISSING");
    expect(res.error.message).toMatch(/Transaction search/);
  });
});

describe("paypal_resend_payment", () => {
  const approveLink = { rel: "payer-action", href: "https://www.paypal.com/checkoutnow?token=5O190127TN364715T" };

  it("returns the approve link of an unpaid order when the email matches", async () => {
    mockFetch([
      { path: ORDER_PATH, reply: () => F.order({ status: "PAYER_ACTION_REQUIRED", captures: [], links: [approveLink] }) },
    ]);
    const res = await server.call("paypal_resend_payment", { payment_id: F.ORDER_ID, email: "ana@example.com" });
    expect(res.data).toMatchObject({ found: true, matchedBy: "email", paymentUrl: approveLink.href });
  });

  it("shares nothing when the email does not match", async () => {
    mockFetch([
      { path: ORDER_PATH, reply: () => F.order({ status: "PAYER_ACTION_REQUIRED", captures: [], links: [approveLink] }) },
    ]);
    const res = await server.call("paypal_resend_payment", { payment_id: F.ORDER_ID, email: "x@y.com" });
    expect(res.error.details.reason).toBe("IDENTITY_MISMATCH");
    expect(res.text).not.toContain("checkoutnow");
  });

  it("refuses when PayPal has no payer on the order", async () => {
    mockFetch([
      {
        path: ORDER_PATH,
        reply: () => F.order({ status: "CREATED", captures: [], payer: null, source: {}, links: [approveLink] }),
      },
    ]);
    const res = await server.call("paypal_resend_payment", { payment_id: F.ORDER_ID, email: "ana@example.com" });
    expect(res.error.details.reason).toBe("NO_PAYER_IDENTITY");
  });

  it("says a captured order is already paid", async () => {
    mockFetch([{ path: ORDER_PATH, reply: () => F.order() }]);
    const res = await server.call("paypal_resend_payment", { payment_id: F.ORDER_ID, email: "ana@example.com" });
    expect(res.data.found).toBe(false);
  });

  it("returns an unpaid invoice's link to its recipient", async () => {
    mockFetch([{ path: "/v2/invoicing/invoices/INV2-Z56S-5LLA-Q52L-CPZ5", reply: () => F.invoice() }]);
    const res = await server.call("paypal_resend_payment", {
      payment_id: "inv2-z56s-5lla-q52l-cpz5",
      email: "Bia@example.com",
    });
    expect(res.data).toMatchObject({ found: true, paymentUrl: expect.stringMatching(/^https:\/\/www\.paypal\.com\/invoice/) });
  });

  it("asks for an email or phone first", async () => {
    const { calls } = mockFetch([]);
    const res = await server.call("paypal_resend_payment", { payment_id: F.ORDER_ID });
    expect(res.error.code).toBe("BAD_INPUT");
    expect(calls).toHaveLength(0);
  });
});

describe("paypal_refund", () => {
  const routes = ({ captureStatus = "COMPLETED", refunds = [], post } = {}) => [
    { path: CAPTURE_PATH, reply: () => F.capture({ status: captureStatus }) },
    { path: ORDER_PATH, reply: () => F.order({ refunds }) },
    noDisputes,
    {
      method: "POST",
      path: `${CAPTURE_PATH}/refund`,
      reply: post || ((ctx) => ({ status: 201, body: F.refund({ id: "NEW0000000000000R", amount: ctx.body.amount || { currency_code: "USD", value: "100.00" }, create_time: new Date().toISOString() }) })),
    },
  ];
  const posts = (apiCalls) => apiCalls().filter((c) => c.method === "POST");

  it("refunds in full with an empty body and a PayPal-Request-Id", async () => {
    const { apiCalls } = mockFetch(routes());
    const res = await server.call("paypal_refund", { payment_id: F.CAPTURE_ID, currency: "usd" });
    expect(res.data.refund).toMatchObject({ refundId: "NEW0000000000000R", status: "succeeded" });
    const [post] = posts(apiCalls);
    expect(post.body).toEqual({});
    expect(post.init.headers["PayPal-Request-Id"]).toMatch(/^hay-[0-9a-f]{40}$/);
    expect(res.data.refundableAfter).toBe(0);
  });

  it("refunds part of what is left, as a decimal string", async () => {
    const { apiCalls } = mockFetch(routes({ captureStatus: "PARTIALLY_REFUNDED", refunds: [F.refund()] }));
    const res = await server.call("paypal_refund", { payment_id: F.CAPTURE_ID, amount: 30.5, currency: "USD", note_to_payer: "Late delivery" });
    const [post] = posts(apiCalls);
    expect(post.body).toEqual({ amount: { value: "30.50", currency_code: "USD" }, note_to_payer: "Late delivery" });
    expect(res.data.refundableAfter).toBe(49.5);
  });

  it("refuses more than what is left, without posting", async () => {
    const { apiCalls } = mockFetch(routes({ captureStatus: "PARTIALLY_REFUNDED", refunds: [F.refund()] }));
    const res = await server.call("paypal_refund", { payment_id: F.CAPTURE_ID, amount: 90, currency: "USD" });
    expect(res.error.details.reason).toBe("EXCEEDS_REFUNDABLE");
    expect(posts(apiCalls)).toHaveLength(0);
  });

  it("refuses while a dispute is open, without posting", async () => {
    const { apiCalls } = mockFetch([
      { path: "/v1/customer/disputes", reply: () => ({ items: [F.dispute()] }) },
      ...routes(),
    ]);
    const res = await server.call("paypal_refund", { payment_id: F.CAPTURE_ID, currency: "USD" });
    expect(res.error.details.reason).toBe("DISPUTE_OPEN");
    expect(posts(apiCalls)).toHaveLength(0);
  });

  it("refuses a different currency, without posting", async () => {
    const { apiCalls } = mockFetch(routes());
    const res = await server.call("paypal_refund", { payment_id: F.CAPTURE_ID, currency: "EUR" });
    expect(res.error.details.reason).toBe("CURRENCY_MISMATCH");
    expect(posts(apiCalls)).toHaveLength(0);
  });

  it("refuses a fully refunded payment", async () => {
    const { apiCalls } = mockFetch(routes({ captureStatus: "REFUNDED" }));
    const res = await server.call("paypal_refund", { payment_id: F.CAPTURE_ID, currency: "USD" });
    expect(res.error.details.reason).toBe("ALREADY_REFUNDED");
    expect(posts(apiCalls)).toHaveLength(0);
  });

  it("refuses when PayPal does not list the earlier refunds", async () => {
    const { apiCalls } = mockFetch([
      { path: CAPTURE_PATH, reply: () => F.capture({ status: "PARTIALLY_REFUNDED", supplementary_data: {} }) },
      noDisputes,
    ]);
    const res = await server.call("paypal_refund", { payment_id: F.CAPTURE_ID, amount: 10, currency: "USD" });
    expect(res.error.details.reason).toBe("REFUNDS_UNKNOWN");
    expect(posts(apiCalls)).toHaveLength(0);
  });

  it("returns a same-amount refund from the last minutes instead of a second one", async () => {
    const recent = F.refund({ amount: { currency_code: "USD", value: "20.00" }, create_time: new Date().toISOString() });
    const { apiCalls } = mockFetch(routes({ captureStatus: "PARTIALLY_REFUNDED", refunds: [recent] }));
    const res = await server.call("paypal_refund", { payment_id: F.CAPTURE_ID, amount: 20, currency: "USD" });
    expect(res.data.alreadyRequested).toBe(true);
    expect(posts(apiCalls)).toHaveLength(0);
  });

  it("reports a pending refund honestly", async () => {
    mockFetch(routes({ post: () => ({ status: 201, body: F.refund({ status: "PENDING", status_details: { reason: "ECHECK" } }) }) }));
    const res = await server.call("paypal_refund", { payment_id: F.CAPTURE_ID, currency: "USD" });
    expect(res.data.refund.status).toBe("pending");
    expect(res.data.note).toMatch(/do not say the money has arrived/);
  });

  it("never replays a refund POST that failed with a 5xx: OUTCOME_UNKNOWN", async () => {
    const { apiCalls } = mockFetch(routes({ post: () => ({ status: 500, body: { name: "INTERNAL_SERVER_ERROR" } }) }));
    const res = await server.call("paypal_refund", { payment_id: F.CAPTURE_ID, currency: "USD" });
    expect(res.error.code).toBe("OUTCOME_UNKNOWN");
    expect(posts(apiCalls)).toHaveLength(1);
  });

  it("maps PayPal's REFUND_AMOUNT_EXCEEDED and TRANSACTION_DISPUTED", async () => {
    mockFetch(
      routes({
        post: () => ({
          status: 422,
          body: { name: "UNPROCESSABLE_ENTITY", details: [{ issue: "REFUND_AMOUNT_EXCEEDED", description: "too much" }] },
        }),
      }),
    );
    let res = await server.call("paypal_refund", { payment_id: F.CAPTURE_ID, currency: "USD" });
    expect(res.error.details.reason).toBe("EXCEEDS_REFUNDABLE");
    mockFetch(
      routes({
        post: () => ({ status: 422, body: { details: [{ issue: "TRANSACTION_DISPUTED" }] } }),
      }),
    );
    res = await server.call("paypal_refund", { payment_id: F.CAPTURE_ID, amount: 5, currency: "USD" });
    expect(res.error.details.reason).toBe("DISPUTE_OPEN");
  });

  it("formats zero-decimal currencies without decimals", async () => {
    const { apiCalls } = mockFetch([
      { path: CAPTURE_PATH, reply: () => F.capture({ amount: { currency_code: "JPY", value: "5000" } }) },
      { path: ORDER_PATH, reply: () => F.order() },
      noDisputes,
      { method: "POST", path: `${CAPTURE_PATH}/refund`, reply: (ctx) => ({ status: 201, body: F.refund({ amount: ctx.body.amount }) }) },
    ]);
    await server.call("paypal_refund", { payment_id: F.CAPTURE_ID, amount: 1200, currency: "JPY" });
    expect(posts(apiCalls)[0].body.amount).toEqual({ value: "1200", currency_code: "JPY" });
  });
});

describe("paypal_refund_status", () => {
  it("lists the payment's refunds with notes", async () => {
    mockFetch([
      { path: CAPTURE_PATH, reply: () => F.capture({ status: "PARTIALLY_REFUNDED" }) },
      { path: ORDER_PATH, reply: () => F.order({ refunds: [F.refund({ status: "PENDING" })] }) },
    ]);
    const res = await server.call("paypal_refund_status", { payment_id: F.CAPTURE_ID });
    expect(res.data.refunds[0]).toMatchObject({ status: "pending" });
    expect(res.data.refunds[0].note).toMatch(/being processed/);
  });

  it("reads one refund by id", async () => {
    mockFetch([{ path: "/v2/payments/refunds/1JU08902781691411", reply: () => F.refund() }]);
    const res = await server.call("paypal_refund_status", { refund_id: "1JU08902781691411" });
    expect(res.data.refunds[0]).toMatchObject({ refundId: "1JU08902781691411", status: "succeeded" });
  });

  it("is NOT_FOUND for an unknown refund", async () => {
    mockFetch([]);
    const res = await server.call("paypal_refund_status", { refund_id: "NOPE" });
    expect(res.error.code).toBe("NOT_FOUND");
  });
});

describe("helpers", () => {
  it("matches store order numbers leniently but not partial numbers", () => {
    expect(matchesOrderNumber("WC-1042", "1042")).toBe(true);
    expect(matchesOrderNumber("#1042", "1042")).toBe(true);
    expect(matchesOrderNumber("1042", "#1042")).toBe(true);
    expect(matchesOrderNumber("WC-21042", "1042")).toBe(false);
    expect(matchesOrderNumber(null, "1042")).toBe(false);
  });

  it("tells ids apart", () => {
    expect(idKind("INV2-Z56S-5LLA-Q52L-CPZ5")).toBe("invoice");
    expect(idKind("PP-D-27803")).toBe("dispute");
    expect(idKind(F.CAPTURE_ID)).toBe("transaction");
  });

  it("treats a pending capture held by a complaint as in_dispute", () => {
    const p = normalizeCapture(F.capture({ status: "PENDING", status_details: { reason: "BUYER_COMPLAINT" } }));
    expect(p.status).toBe("in_dispute");
  });
});
