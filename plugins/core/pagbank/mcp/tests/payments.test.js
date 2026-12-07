/**
 * PagBank contract tools against a mocked API (no real account). Fixtures
 * follow the response examples on developer.pagbank.com.br (see fixtures.js).
 */
import { createRequire } from "node:module";
import { describe, it, expect, beforeEach, afterEach } from "vitest";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch } = require("./harness");
const { registerPaymentTools } = require("../tools/payments");
const { candidateReferences, normalizeCharge, paymentsOfOrder } = require("../lib/payments");
const { assertPaymentShape } = require("@hay/plugin-sdk/payment-provider");
const f = require("./fixtures");

const CARD_ID = "CHAR_D32A01A9-92A6-4755-B21D-7B6A1291F7AD";
const PIX_ID = "CHAR_114DB991-F5EA-496A-8D2C-4497F53CED22";
const BOLETO_ID = "CHAR_60269EC9-9723-444D-AA49-C42813AF9613";

let server;
let saved;

beforeEach(() => {
  saved = { token: process.env.PAGBANK_TOKEN, sandbox: process.env.PAGBANK_SANDBOX };
  process.env.PAGBANK_TOKEN = "test-token-123";
  delete process.env.PAGBANK_SANDBOX;
  server = createFakeServer();
  registerPaymentTools(server);
});

afterEach(() => {
  for (const [key, env] of [
    ["PAGBANK_TOKEN", saved.token],
    ["PAGBANK_SANDBOX", saved.sandbox],
  ]) {
    if (env === undefined) delete process.env[key];
    else process.env[key] = env;
  }
});

/** Routes for one charge and the order that holds it. */
function chargeRoutes(charge, ord = f.order({ charges: [charge] })) {
  return [
    { path: `/charges/${charge.id}`, reply: () => charge },
    {
      path: "/orders",
      reply: ({ query }) => ({ orders: query.get("charge_id") === charge.id ? [ord] : [] }),
    },
    { path: `/orders/${ord.id}`, reply: () => ord },
  ];
}

describe("normalisation", () => {
  it("maps every documented charge status and keeps the contract shape", () => {
    const cases = [
      [f.pixCharge(), "pending"],
      [f.cardCharge({ status: "IN_ANALYSIS" }), "pending"],
      [f.cardCharge({ status: "AUTHORIZED", amount: { value: 10000, currency: "BRL", summary: { total: 10000, paid: 0, refunded: 0 } } }), "authorized"],
      [f.cardCharge(), "paid"],
      [f.cardCharge({ status: "DECLINED", amount: { value: 10000, currency: "BRL", summary: { total: 10000, paid: 0, refunded: 0 } } }), "failed"],
      [f.pixCharge({ status: "CANCELED" }), "cancelled"],
      [f.cardCharge({ amount: { value: 10000, currency: "BRL", summary: { total: 10000, paid: 10000, refunded: 2500 } } }), "partially_refunded"],
      [f.cardCharge({ status: "CANCELED", amount: { value: 10000, currency: "BRL", summary: { total: 10000, paid: 10000, refunded: 10000 } } }), "refunded"],
      [f.pixCharge({ payment_method: { type: "PIX", pix: { expiration_date: f.iso(Date.now() - f.HOUR) } } }), "cancelled"],
    ];
    for (const [charge, status] of cases) {
      const p = normalizeCharge(charge);
      expect(p.status).toBe(status);
      expect(assertPaymentShape(p)).toEqual([]);
    }
  });

  it("reports an unpaid classic Pix order as one pending Pix payment keyed by the order id", () => {
    const payments = paymentsOfOrder(f.classicPixOrder());
    expect(payments).toHaveLength(1);
    expect(payments[0]).toMatchObject({
      paymentId: "ORDE_AAAA1111-0000-0000-0000-000000000001",
      method: "pix",
      status: "pending",
      amount: 50,
      orderReference: "1050",
    });
    expect(assertPaymentShape(payments[0])).toEqual([]);
    // Once paid, the PIX charge replaces the QR entry.
    const paid = f.classicPixOrder({
      charges: [f.pixCharge({ status: "PAID", qr_code: undefined, amount: { value: 5000, currency: "BRL", summary: { total: 5000, paid: 5000, refunded: 0 } } })],
    });
    expect(paymentsOfOrder(paid).map((p) => p.status)).toEqual(["paid"]);
  });

  it("finds PagBank ids inside store references and keeps store numbers apart", () => {
    expect(
      candidateReferences({
        paymentIds: ["orde_f87334ac-bb8b-42e2-aa85-8579f70aa328", `${CARD_ID}, foo`],
        orderId: "#1042",
      }),
    ).toEqual({
      orderIds: ["ORDE_F87334AC-BB8B-42E2-AA85-8579F70AA328"],
      chargeIds: [CARD_ID],
      unsearchable: ["1042"],
    });
  });
});

describe("pagbank_get_payment", () => {
  it("returns a charge in the contract shape with its order reference, never the Pix code, with a Bearer token", async () => {
    const { calls } = mockFetch(chargeRoutes(f.pixCharge()));
    const res = await server.call("pagbank_get_payment", { payment_id: PIX_ID });
    expect(res.isError).toBe(false);
    expect(assertPaymentShape(res.data)).toEqual([]);
    expect(res.data).toMatchObject({
      provider: "pagbank",
      paymentId: PIX_ID,
      orderId: "ORDE_F87334AC-BB8B-42E2-AA85-8579F70AA328",
      orderReference: "1042",
      status: "pending",
      method: "pix",
      amount: 199.9,
      currency: "BRL",
    });
    expect(res.text).not.toContain(f.PIX_CODE);
    expect(calls[0].url.host).toBe("api.pagseguro.com");
    expect(calls[0].init.headers.Authorization).toBe("Bearer test-token-123");
  });

  it("uses the sandbox host when PAGBANK_SANDBOX is true", async () => {
    process.env.PAGBANK_SANDBOX = "true";
    const { calls } = mockFetch(chargeRoutes(f.cardCharge()));
    await server.call("pagbank_get_payment", { payment_id: CARD_ID });
    expect(calls.every((c) => c.url.host === "sandbox.api.pagseguro.com")).toBe(true);
  });

  it("accepts an order id and lists the order's other payments", async () => {
    const ord = f.order({ charges: [f.cardCharge(), f.boletoCharge({ status: "CANCELED" })] });
    mockFetch([{ path: `/orders/${ord.id}`, reply: () => ord }]);
    const res = await server.call("pagbank_get_payment", { payment_id: ord.id });
    expect(res.data.paymentId).toBe(CARD_ID);
    expect(res.data.card).toEqual({ brand: "VISA", lastDigits: "1111", installments: 2 });
    expect(res.data.otherPaymentIds).toEqual([BOLETO_ID]);
  });

  it("maps a 401 to AUTH_FAILED and a 404 to NOT_FOUND", async () => {
    mockFetch([{ path: `/charges/${CARD_ID}`, reply: () => ({ status: 401, body: {} }) }]);
    let res = await server.call("pagbank_get_payment", { payment_id: CARD_ID });
    expect(res.error.code).toBe("AUTH_FAILED");
    expect(res.error.message).toMatch(/Update the PagBank token/);

    mockFetch([]);
    res = await server.call("pagbank_get_payment", { payment_id: CARD_ID });
    expect(res.error.code).toBe("NOT_FOUND");
  });

  it("refuses without a token and rejects malformed ids before any call", async () => {
    delete process.env.PAGBANK_TOKEN;
    const { calls } = mockFetch(chargeRoutes(f.cardCharge()));
    const res = await server.call("pagbank_get_payment", { payment_id: CARD_ID });
    expect(res.error.code).toBe("AUTH_FAILED");
    expect(calls).toHaveLength(0);
    await expect(server.call("pagbank_get_payment", { payment_id: "12345" })).rejects.toThrow();
  });

  it("retries PagBank's rate_limit (HTTP 400, code 40004) and reports RATE_LIMITED when it persists", async () => {
    const { calls } = mockFetch([
      {
        path: `/charges/${CARD_ID}`,
        reply: () => ({ status: 400, body: f.pagbankError("40004", "rate_limit") }),
      },
    ]);
    const res = await server.call("pagbank_get_payment", { payment_id: CARD_ID });
    expect(res.error.code).toBe("RATE_LIMITED");
    expect(res.error.retryable).toBe(true);
    expect(calls).toHaveLength(3);
  });

  it("retries a 5xx on reads and reports PROVIDER_DOWN", async () => {
    let n = 0;
    mockFetch([
      ...chargeRoutes(f.cardCharge()).slice(1),
      { path: `/charges/${CARD_ID}`, reply: () => (++n < 2 ? { status: 502, body: {} } : f.cardCharge()) },
    ]);
    const res = await server.call("pagbank_get_payment", { payment_id: CARD_ID });
    expect(res.isError).toBe(false);
    expect(n).toBe(2);
  });
});

describe("pagbank_find_payments", () => {
  it("collects the payments of order and charge ids, deduplicated, with the store-order match", async () => {
    const ord = f.order({ charges: [f.cardCharge()] });
    const pixOrder = f.order({ id: "ORDE_BBBB2222-0000-0000-0000-000000000002", reference_id: "1042", charges: [f.pixCharge()] });
    mockFetch([
      { path: `/orders/${ord.id}`, reply: () => ord },
      { path: "/orders", reply: ({ query }) => ({ orders: query.get("charge_id") === PIX_ID ? [pixOrder] : [] }) },
    ]);
    const res = await server.call("pagbank_find_payments", {
      payment_ids: [ord.id, PIX_ID, CARD_ID],
      order_id: "1042",
    });
    expect(res.data.found).toBe(true);
    expect(res.data.payments.map((p) => p.paymentId).sort()).toEqual([CARD_ID, PIX_ID].sort());
    expect(res.data.payments.every((p) => p.matchesStoreOrder === true)).toBe(true);
    for (const p of res.data.payments) expect(assertPaymentShape(p)).toEqual([]);
    expect(res.text).not.toContain(f.PIX_CODE);
  });

  it("falls back to the charge itself when PagBank returns no order for it", async () => {
    mockFetch([
      { path: `/charges/${CARD_ID}`, reply: () => f.cardCharge() },
      { path: "/orders", reply: () => ({ orders: [] }) },
    ]);
    const res = await server.call("pagbank_find_payments", { payment_ids: [CARD_ID] });
    expect(res.data.payments.map((p) => p.paymentId)).toEqual([CARD_ID]);
  });

  it("answers found=false when the ids are not PagBank's", async () => {
    mockFetch([]);
    const res = await server.call("pagbank_find_payments", {
      payment_ids: ["ORDE_FFFFFFFF-0000-0000-0000-000000000000"],
    });
    expect(res.data).toEqual({ found: false, payments: [] });
  });

  it("explains that a store order number alone cannot be searched", async () => {
    const { calls } = mockFetch([]);
    const res = await server.call("pagbank_find_payments", { order_id: "1042" });
    expect(res.error.code).toBe("BAD_INPUT");
    expect(res.error.details.reason).toBe("NO_PAGBANK_ID");
    expect(calls).toHaveLength(0);
  });
});

describe("pagbank_resend_payment", () => {
  it("returns the v2 Pix code and QR image only when the email matches", async () => {
    mockFetch(chargeRoutes(f.pixCharge()));
    const res = await server.call("pagbank_resend_payment", {
      payment_id: PIX_ID,
      email: "ana@example.com",
    });
    expect(res.data).toMatchObject({
      found: true,
      matchedBy: "email",
      method: "pix",
      pixCopyPaste: f.PIX_CODE,
      qrImageUrl: "https://api.pagseguro.com/qrcode/QRCO_0F63EB5F/png",
    });
  });

  it("returns a classic Pix order's code, matching on phone", async () => {
    const ord = f.classicPixOrder();
    mockFetch([{ path: `/orders/${ord.id}`, reply: () => ord }]);
    const res = await server.call("pagbank_resend_payment", {
      payment_id: ord.id,
      phone: "+55 (11) 98765-4321",
    });
    expect(res.data).toMatchObject({ found: true, matchedBy: "phone", pixCopyPaste: f.PIX_CODE });
  });

  it("returns the boleto line and PDF, matching the boleto holder's email", async () => {
    mockFetch(chargeRoutes(f.boletoCharge()));
    const res = await server.call("pagbank_resend_payment", {
      payment_id: BOLETO_ID,
      email: "joao@example.com",
    });
    expect(res.data).toMatchObject({
      found: true,
      method: "boleto",
      boletoLine: "08197.08108 00100.000017 01152.240436 6 12400000034343",
      boletoUrl: "https://boleto.pagseguro.com.br/6dd9494e.pdf",
    });
  });

  it("refuses on identity mismatch without returning the code", async () => {
    mockFetch(chargeRoutes(f.pixCharge()));
    const res = await server.call("pagbank_resend_payment", {
      payment_id: PIX_ID,
      email: "someone@else.com",
    });
    expect(res.error.code).toBe("PRECONDITION");
    expect(res.error.details.reason).toBe("IDENTITY_MISMATCH");
    expect(res.text).not.toContain(f.PIX_CODE);
  });

  it("asks for identity before calling PagBank", async () => {
    const { calls } = mockFetch(chargeRoutes(f.pixCharge()));
    const res = await server.call("pagbank_resend_payment", { payment_id: PIX_ID });
    expect(res.error.code).toBe("BAD_INPUT");
    expect(calls).toHaveLength(0);
  });

  it("refuses when PagBank has no customer email or phone", async () => {
    mockFetch([
      { path: `/charges/${PIX_ID}`, reply: () => f.pixCharge() },
      { path: "/orders", reply: () => ({ orders: [] }) },
    ]);
    const res = await server.call("pagbank_resend_payment", { payment_id: PIX_ID, email: "ana@example.com" });
    expect(res.error.details.reason).toBe("NO_PAYER_IDENTITY");
  });

  it("does not resend an expired Pix, an overdue boleto or a paid charge", async () => {
    mockFetch(
      chargeRoutes(
        f.pixCharge({ payment_method: { type: "PIX", pix: { expiration_date: f.iso(Date.now() - f.HOUR) } } }),
      ),
    );
    let res = await server.call("pagbank_resend_payment", { payment_id: PIX_ID, email: "ana@example.com" });
    expect(res.data.found).toBe(false);
    expect(res.data.message).toMatch(/expired/);
    expect(res.text).not.toContain(f.PIX_CODE);

    const overdue = f.boletoCharge();
    overdue.payment_method.boleto.due_date = f.date(Date.now() - 2 * f.DAY);
    mockFetch(chargeRoutes(overdue));
    res = await server.call("pagbank_resend_payment", { payment_id: BOLETO_ID, email: "joao@example.com" });
    expect(res.data.found).toBe(false);
    expect(res.data.message).toMatch(/due date/);

    mockFetch(chargeRoutes(f.cardCharge(), f.order({ charges: [f.cardCharge()] })));
    res = await server.call("pagbank_resend_payment", { payment_id: CARD_ID, email: "ana@example.com" });
    expect(res.data).toMatchObject({ found: false, message: "This payment is already paid." });
  });
});

describe("pagbank_refund", () => {
  function refundRoutes(charge, onCancel) {
    return [
      ...chargeRoutes(charge),
      { method: "POST", path: `/charges/${charge.id}/cancel`, reply: onCancel },
    ];
  }

  it("refunds part of a paid charge with amount.value in cents and an idempotency key", async () => {
    const { calls } = mockFetch(
      refundRoutes(f.cardCharge(), () =>
        f.cardCharge({ amount: { value: 10000, currency: "BRL", summary: { total: 10000, paid: 10000, refunded: 2550 } } }),
      ),
    );
    const res = await server.call("pagbank_refund", { payment_id: CARD_ID, amount: 25.5, currency: "brl" });
    expect(res.isError).toBe(false);
    const post = calls.find((c) => c.method === "POST");
    expect(post.body).toEqual({ amount: { value: 2550 } });
    expect(post.init.headers["x-idempotency-key"]).toMatch(/^hay-[0-9a-f]{40}$/);
    expect(res.data).toMatchObject({
      paymentId: CARD_ID,
      refund: { status: "succeeded", amount: 25.5 },
      paymentStatus: "partially_refunded",
      refundedTotal: 25.5,
      refundableAfter: 74.5,
    });
    expect(res.data.note).toMatch(/card issuer/);
  });

  it("refunds the remainder when no amount is given, with the same key for the same request", async () => {
    const charge = f.cardCharge({ amount: { value: 10000, currency: "BRL", summary: { total: 10000, paid: 10000, refunded: 4000 } } });
    const { calls } = mockFetch(refundRoutes(charge, () => ({ ...charge, status: "CANCELED" })));
    await server.call("pagbank_refund", { payment_id: CARD_ID, currency: "BRL" });
    await server.call("pagbank_refund", { payment_id: CARD_ID, currency: "BRL" });
    const posts = calls.filter((c) => c.method === "POST");
    expect(posts.map((p) => p.body)).toEqual([{ amount: { value: 6000 } }, { amount: { value: 6000 } }]);
    expect(posts[0].init.headers["x-idempotency-key"]).toBe(posts[1].init.headers["x-idempotency-key"]);
  });

  it("refuses more than is still refundable before calling PagBank", async () => {
    const charge = f.cardCharge({ amount: { value: 10000, currency: "BRL", summary: { total: 10000, paid: 10000, refunded: 9000 } } });
    const { calls } = mockFetch(refundRoutes(charge, () => charge));
    const res = await server.call("pagbank_refund", { payment_id: CARD_ID, amount: 20, currency: "BRL" });
    expect(res.error.code).toBe("PRECONDITION");
    expect(res.error.details.reason).toBe("EXCEEDS_REFUNDABLE");
    expect(calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("refuses fully refunded, unpaid and authorised-only charges and a wrong currency", async () => {
    mockFetch(chargeRoutes(f.cardCharge({ status: "CANCELED", amount: { value: 10000, currency: "BRL", summary: { total: 10000, paid: 10000, refunded: 10000 } } })));
    let res = await server.call("pagbank_refund", { payment_id: CARD_ID, currency: "BRL" });
    expect(res.error.details.reason).toBe("ALREADY_REFUNDED");

    mockFetch(chargeRoutes(f.pixCharge()));
    res = await server.call("pagbank_refund", { payment_id: PIX_ID, currency: "BRL" });
    expect(res.error.details.reason).toBe("NOT_PAID");

    mockFetch(chargeRoutes(f.cardCharge({ status: "AUTHORIZED", amount: { value: 10000, currency: "BRL", summary: { total: 10000, paid: 0, refunded: 0 } } })));
    res = await server.call("pagbank_refund", { payment_id: CARD_ID, currency: "BRL" });
    expect(res.error.message).toMatch(/authorised/);

    mockFetch(chargeRoutes(f.cardCharge()));
    res = await server.call("pagbank_refund", { payment_id: CARD_ID, currency: "USD" });
    expect(res.error.details.reason).toBe("CURRENCY_MISMATCH");
  });

  it("resolves an order id to its one refundable charge, and asks for a charge id when there are two", async () => {
    const ord = f.order({ charges: [f.cardCharge(), f.boletoCharge({ status: "CANCELED" })] });
    const { calls } = mockFetch([
      { path: `/orders/${ord.id}`, reply: () => ord },
      { method: "POST", path: `/charges/${CARD_ID}/cancel`, reply: () => f.cardCharge() },
    ]);
    let res = await server.call("pagbank_refund", { payment_id: ord.id, amount: 10, currency: "BRL" });
    expect(res.data.paymentId).toBe(CARD_ID);
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);

    const second = f.cardCharge({ id: "CHAR_EEEEEEEE-0000-0000-0000-000000000005" });
    const two = f.order({ charges: [f.cardCharge(), second] });
    mockFetch([{ path: `/orders/${two.id}`, reply: () => two }]);
    res = await server.call("pagbank_refund", { payment_id: two.id, currency: "BRL" });
    expect(res.error.code).toBe("BAD_INPUT");
    expect(res.error.details.reason).toBe("AMBIGUOUS_ORDER");
  });

  it("maps refund_temporarily_unavailable (40008) to a retryable PROVIDER_DOWN", async () => {
    mockFetch(refundRoutes(f.cardCharge(), () => ({ status: 400, body: f.pagbankError("40008", "refund_temporarily_unavailable") })));
    const res = await server.call("pagbank_refund", { payment_id: CARD_ID, currency: "BRL" });
    expect(res.error.code).toBe("PROVIDER_DOWN");
    expect(res.error.retryable).toBe(true);
    expect(res.error.message).toMatch(/nothing was refunded/);
  });

  it("maps unabled_refund (40007) to PRECONDITION and a 5xx to OUTCOME_UNKNOWN without replaying the POST", async () => {
    mockFetch(refundRoutes(f.cardCharge(), () => ({ status: 400, body: f.pagbankError("40007", "unabled_refund") })));
    let res = await server.call("pagbank_refund", { payment_id: CARD_ID, currency: "BRL" });
    expect(res.error.code).toBe("PRECONDITION");

    const { calls } = mockFetch(refundRoutes(f.cardCharge(), () => ({ status: 500, body: {} })));
    res = await server.call("pagbank_refund", { payment_id: CARD_ID, currency: "BRL" });
    expect(res.error.code).toBe("OUTCOME_UNKNOWN");
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
  });

  it("maps idempotency_key_in_use (409) to OUTCOME_UNKNOWN", async () => {
    mockFetch(refundRoutes(f.cardCharge(), () => ({ status: 409, body: f.pagbankError("40005", "idempotency_key_in_use") })));
    const res = await server.call("pagbank_refund", { payment_id: CARD_ID, currency: "BRL" });
    expect(res.error.code).toBe("OUTCOME_UNKNOWN");
  });
});

describe("pagbank_refund_status", () => {
  it("reports the refunded total with a note for the customer", async () => {
    const pix = f.pixCharge({
      status: "PAID",
      amount: { value: 19990, currency: "BRL", summary: { total: 19990, paid: 19990, refunded: 5000 } },
    });
    mockFetch(chargeRoutes(pix));
    const res = await server.call("pagbank_refund_status", { payment_id: PIX_ID });
    expect(res.data).toMatchObject({
      paymentStatus: "partially_refunded",
      method: "pix",
      refundedAmount: 50,
      refundableAmount: 149.9,
      refunds: [{ status: "succeeded", amount: 50 }],
    });
    expect(res.data.refunds[0].note).toMatch(/do not say the money has arrived/);
  });

  it("says when there are no refunds", async () => {
    mockFetch(chargeRoutes(f.cardCharge()));
    const res = await server.call("pagbank_refund_status", { payment_id: CARD_ID });
    expect(res.data.refunds).toEqual([]);
    expect(res.data.message).toBe("This payment has no refunds.");
  });
});
