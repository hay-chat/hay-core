/**
 * Pagar.me contract tools against a mocked API (no real account). Fixtures
 * follow the response examples on docs.pagar.me (charges, Pix, boleto, cancel).
 */
import { createRequire } from "node:module";
import { describe, it, expect, beforeEach, afterEach } from "vitest";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch } = require("./harness");
const { registerPaymentTools } = require("../tools/payments");
const { candidateReferences, normalizePayment } = require("../lib/payments");
const { assertPaymentShape } = require("@hay/plugin-sdk/payment-provider");

const HOUR = 60 * 60 * 1000;
const iso = (ms) => new Date(ms).toISOString();
const BASE = "/core/v5";

const customer = {
  id: "cus_7g1QJ2AidijyRlLW",
  name: "Ana Souza",
  email: "Ana@Example.com",
  document: "29704428685",
  phones: { mobile_phone: { country_code: "55", area_code: "11", number: "987654321" } },
};

const PIX_CODE =
  "00020126580014br.gov.bcb.pix0136a1b2c3d4-e5f6-7890-abcd-ef1234567890520400005303986";

function pixPending(overrides = {}) {
  return {
    id: "ch_pix1111111111",
    code: "1042",
    amount: 19990,
    status: "pending",
    currency: "BRL",
    payment_method: "pix",
    created_at: iso(Date.now() - HOUR),
    updated_at: iso(Date.now() - HOUR),
    customer,
    order: { id: "or_aaaa1111", code: "1042" },
    last_transaction: {
      id: "tran_pix1",
      transaction_type: "pix",
      amount: 19990,
      status: "waiting_payment",
      qr_code: PIX_CODE,
      qr_code_url: "https://api.pagar.me/core/v5/transactions/tran_pix1/qrcode?payment_method=pix",
      expires_at: iso(Date.now() + HOUR),
    },
    ...overrides,
  };
}

function boletoPending(overrides = {}) {
  return {
    id: "ch_bol2222222222",
    code: "1044",
    amount: 2990,
    status: "pending",
    currency: "BRL",
    payment_method: "boleto",
    created_at: iso(Date.now() - HOUR),
    customer,
    last_transaction: {
      id: "tran_bol1",
      transaction_type: "boleto",
      amount: 2990,
      status: "generated",
      url: "https://pagar.me/boleto/tran_bol1",
      pdf: "https://pagar.me/boleto/tran_bol1?format=pdf",
      line: "34191790010104351004791020150008291070026000",
      due_at: iso(Date.now() + 48 * HOUR),
    },
    ...overrides,
  };
}

function cardPaid(overrides = {}) {
  return {
    id: "ch_card333333333",
    code: "1043",
    amount: 10000,
    paid_amount: 10000,
    status: "paid",
    currency: "BRL",
    payment_method: "credit_card",
    paid_at: "2026-10-20T13:00:05Z",
    created_at: "2026-10-20T13:00:00Z",
    updated_at: "2026-10-20T13:00:05Z",
    customer: { ...customer, email: "bia@example.com", phones: {} },
    last_transaction: {
      id: "tran_card1",
      transaction_type: "credit_card",
      amount: 10000,
      status: "captured",
      installments: 2,
      acquirer_message: "Transação capturada com sucesso",
      card: { brand: "Visa", last_four_digits: "0010", first_six_digits: "400000" },
    },
    ...overrides,
  };
}

let server;
let env;

beforeEach(() => {
  env = process.env.PAGARME_SECRET_KEY;
  process.env.PAGARME_SECRET_KEY = "sk_test_abc123";
  server = createFakeServer();
  registerPaymentTools(server);
});

afterEach(() => {
  if (env === undefined) delete process.env.PAGARME_SECRET_KEY;
  else process.env.PAGARME_SECRET_KEY = env;
});

describe("pagarme_get_payment", () => {
  it("returns the contract shape, never the Pix code, and sends Basic auth with the secret key", async () => {
    const { calls } = mockFetch([
      { path: `${BASE}/charges/ch_pix1111111111`, reply: () => pixPending() },
    ]);
    const res = await server.call("pagarme_get_payment", { payment_id: "ch_pix1111111111" });
    expect(assertPaymentShape(res.data)).toEqual([]);
    expect(res.data).toMatchObject({
      provider: "pagarme",
      status: "pending",
      method: "pix",
      amount: 199.9,
      currency: "BRL",
      orderReference: "1042",
      orderId: "or_aaaa1111",
    });
    expect(res.data.expiresAt).toBeTruthy();
    expect(res.text).not.toContain("000201");
    expect(res.text).not.toContain("qrcode");
    const auth = calls[0].init.headers.Authorization;
    expect(auth).toBe(`Basic ${Buffer.from("sk_test_abc123:").toString("base64")}`);
    expect(calls[0].url.origin).toBe("https://api.pagar.me");
  });

  it("shows a boleto's due date but not its line, and card brand + decline reason", async () => {
    mockFetch([
      { path: `${BASE}/charges/ch_bol2222222222`, reply: () => boletoPending() },
      {
        path: `${BASE}/charges/ch_fail`,
        reply: () =>
          cardPaid({
            id: "ch_fail",
            status: "failed",
            paid_amount: 0,
            last_transaction: {
              ...cardPaid().last_transaction,
              status: "not_authorized",
              acquirer_message: "Saldo insuficiente",
            },
          }),
      },
    ]);
    const boleto = await server.call("pagarme_get_payment", { payment_id: "ch_bol2222222222" });
    expect(boleto.data).toMatchObject({ method: "boleto", status: "pending" });
    expect(boleto.data.dueAt).toBeTruthy();
    expect(boleto.text).not.toContain("34191790");
    const failed = await server.call("pagarme_get_payment", { payment_id: "ch_fail" });
    expect(failed.data).toMatchObject({
      status: "failed",
      method: "card",
      declineReason: "Saldo insuficiente",
      card: { brand: "Visa", lastFour: "0010", installments: 2 },
      refundableAmount: 0,
    });
  });

  it("rejects an id that is not a charge id before calling Pagar.me", async () => {
    await expect(server.call("pagarme_get_payment", { payment_id: "1234" })).rejects.toThrow();
  });

  it("maps 401 to AUTH_FAILED, 403 to SCOPE_MISSING, 404 to NOT_FOUND", async () => {
    mockFetch([
      {
        path: `${BASE}/charges/ch_a`,
        reply: () => ({ status: 401, body: { message: "Authorization has been denied" } }),
      },
      { path: `${BASE}/charges/ch_b`, reply: () => ({ status: 403, body: {} }) },
      {
        path: `${BASE}/charges/ch_c`,
        reply: () => ({ status: 404, body: { message: "Charge not found." } }),
      },
    ]);
    const a = await server.call("pagarme_get_payment", { payment_id: "ch_a" });
    expect(a.error.code).toBe("AUTH_FAILED");
    expect(a.error.message).toMatch(/secret key/);
    const b = await server.call("pagarme_get_payment", { payment_id: "ch_b" });
    expect(b.error.code).toBe("SCOPE_MISSING");
    expect(b.error.message).toMatch(/allowlist/);
    const c = await server.call("pagarme_get_payment", { payment_id: "ch_c" });
    expect(c.error.code).toBe("NOT_FOUND");
  });

  it("retries a 429 and reports RATE_LIMITED when it persists", async () => {
    const { calls } = mockFetch([
      {
        path: `${BASE}/charges/ch_r`,
        reply: () => ({ status: 429, body: { message: "Too Many Requests" } }),
      },
    ]);
    const res = await server.call("pagarme_get_payment", { payment_id: "ch_r" });
    expect(res.error.code).toBe("RATE_LIMITED");
    expect(res.error.retryable).toBe(true);
    expect(calls).toHaveLength(3);
  });

  it("fails with AUTH_FAILED without a secret key", async () => {
    delete process.env.PAGARME_SECRET_KEY;
    const { calls } = mockFetch([]);
    const res = await server.call("pagarme_get_payment", { payment_id: "ch_x" });
    expect(res.error.code).toBe("AUTH_FAILED");
    expect(calls).toHaveLength(0);
  });
});

describe("pagarme_find_payments (order mapping)", () => {
  it("sorts references into charge ids, order ids and codes", () => {
    expect(
      candidateReferences({ paymentIds: ["ch_abc, or_def", "tran_x"], orderId: "#1042" }),
    ).toEqual({ chargeIds: ["ch_abc"], orderIds: ["or_def"], codes: ["tran_x", "1042"] });
  });

  it("fetches charges, goes through orders, searches codes and skips unknown ids", async () => {
    const { calls } = mockFetch([
      { path: `${BASE}/charges/ch_card333333333`, reply: () => cardPaid() },
      {
        path: `${BASE}/charges/ch_missing`,
        reply: () => ({ status: 404, body: { message: "Charge not found." } }),
      },
      { path: `${BASE}/charges/ch_pix1111111111`, reply: () => pixPending() },
      {
        path: `${BASE}/orders`,
        reply: ({ query }) => ({
          data:
            query.get("code") === "1042"
              ? [{ id: "or_aaaa1111", code: "1042", charges: [{ id: "ch_pix1111111111" }] }]
              : [],
          paging: { total: 0 },
        }),
      },
      { path: `${BASE}/charges`, reply: () => ({ data: [], paging: { total: 0 } }) },
    ]);
    const res = await server.call("pagarme_find_payments", {
      payment_ids: ["ch_card333333333", "ch_missing"],
      order_id: "1042",
    });
    expect(res.isError).toBe(false);
    expect(res.data.found).toBe(true);
    expect(res.data.payments.map((p) => p.paymentId).sort()).toEqual([
      "ch_card333333333",
      "ch_pix1111111111",
    ]);
    for (const p of res.data.payments) expect(assertPaymentShape(p)).toEqual([]);
    expect(res.text).not.toContain("000201");
    const orderSearch = calls.find((c) => c.path === `${BASE}/orders`);
    expect(orderSearch.query.get("code")).toBe("1042");
  });

  it("follows a Pagar.me order id to its charges", async () => {
    mockFetch([
      {
        path: `${BASE}/orders/or_bbbb2222`,
        reply: () => ({ id: "or_bbbb2222", charges: [{ id: "ch_card333333333" }] }),
      },
      { path: `${BASE}/charges/ch_card333333333`, reply: () => cardPaid() },
    ]);
    const res = await server.call("pagarme_find_payments", { order_id: "or_bbbb2222" });
    expect(res.data.payments).toHaveLength(1);
    expect(res.data.payments[0]).toMatchObject({ status: "paid", method: "card", amount: 100 });
  });

  it("returns found=false when nothing matches, and needs something to look up", async () => {
    mockFetch([
      { path: `${BASE}/orders`, reply: () => ({ data: [] }) },
      { path: `${BASE}/charges`, reply: () => ({ data: [] }) },
    ]);
    const none = await server.call("pagarme_find_payments", { order_id: "9999" });
    expect(none.data).toEqual({ found: false, payments: [] });
    const empty = await server.call("pagarme_find_payments", {});
    expect(empty.error.code).toBe("BAD_INPUT");
  });
});

describe("pagarme_resend_payment (identity-gated)", () => {
  it("returns the Pix code once the email matches the customer", async () => {
    mockFetch([{ path: `${BASE}/charges/ch_pix1111111111`, reply: () => pixPending() }]);
    const res = await server.call("pagarme_resend_payment", {
      payment_id: "ch_pix1111111111",
      email: " ana@example.com ",
    });
    expect(res.data).toMatchObject({ found: true, matchedBy: "email", method: "pix" });
    expect(res.data.pixCopyPaste).toBe(PIX_CODE);
    expect(res.data.paymentUrl).toMatch(/^https:\/\/api\.pagar\.me\//);
    expect(res.data.boletoLine).toBeNull();
  });

  it("returns the boleto line, matching on phone", async () => {
    mockFetch([{ path: `${BASE}/charges/ch_bol2222222222`, reply: () => boletoPending() }]);
    const res = await server.call("pagarme_resend_payment", {
      payment_id: "ch_bol2222222222",
      phone: "+55 (11) 98765-4321",
    });
    expect(res.data).toMatchObject({ found: true, matchedBy: "phone", method: "boleto" });
    expect(res.data.boletoLine).toMatch(/^34191/);
    expect(res.data.paymentUrl).toBe("https://pagar.me/boleto/tran_bol1");
    expect(res.data.pixCopyPaste).toBeNull();
  });

  it("returns nothing on a mismatch, without identity, or with no customer data", async () => {
    mockFetch([
      { path: `${BASE}/charges/ch_pix1111111111`, reply: () => pixPending() },
      {
        path: `${BASE}/charges/ch_nocus`,
        reply: () => pixPending({ id: "ch_nocus", customer: { id: "cus_1" } }),
      },
    ]);
    const mismatch = await server.call("pagarme_resend_payment", {
      payment_id: "ch_pix1111111111",
      email: "someone@else.com",
    });
    expect(mismatch.error.details.reason).toBe("IDENTITY_MISMATCH");
    expect(mismatch.text).not.toContain("000201");

    const none = await server.call("pagarme_resend_payment", { payment_id: "ch_pix1111111111" });
    expect(none.error.code).toBe("BAD_INPUT");

    const noPayer = await server.call("pagarme_resend_payment", {
      payment_id: "ch_nocus",
      email: "ana@example.com",
    });
    expect(noPayer.error.details.reason).toBe("NO_PAYER_IDENTITY");
  });

  it("does not resend a paid charge, an expired Pix or an overdue boleto", async () => {
    mockFetch([
      {
        path: `${BASE}/charges/ch_paid`,
        reply: () => pixPending({ id: "ch_paid", status: "paid", paid_amount: 19990 }),
      },
      {
        path: `${BASE}/charges/ch_expired`,
        reply: () =>
          pixPending({
            id: "ch_expired",
            last_transaction: {
              ...pixPending().last_transaction,
              expires_at: iso(Date.now() - 1000),
            },
          }),
      },
      {
        path: `${BASE}/charges/ch_overdue`,
        reply: () =>
          boletoPending({
            id: "ch_overdue",
            last_transaction: {
              ...boletoPending().last_transaction,
              due_at: iso(Date.now() - HOUR),
            },
          }),
      },
    ]);
    const paid = await server.call("pagarme_resend_payment", {
      payment_id: "ch_paid",
      email: "ana@example.com",
    });
    expect(paid.data).toMatchObject({ found: false });
    expect(paid.text).not.toContain("000201");
    const expired = await server.call("pagarme_resend_payment", {
      payment_id: "ch_expired",
      email: "ana@example.com",
    });
    expect(expired.data.found).toBe(false);
    expect(expired.data.message).toMatch(/expired/);
    expect(expired.text).not.toContain("000201");
    const overdue = await server.call("pagarme_resend_payment", {
      payment_id: "ch_overdue",
      email: "ana@example.com",
    });
    expect(overdue.data.found).toBe(false);
    expect(overdue.data.message).toMatch(/due date/);
    expect(overdue.text).not.toContain("34191790");
  });
});

describe("pagarme_refund (bounded, idempotent)", () => {
  it("refuses a currency that is not the charge's, before refunding", async () => {
    const { calls } = mockFetch([
      { path: `${BASE}/charges/ch_card333333333`, reply: () => cardPaid() },
    ]);
    const res = await server.call("pagarme_refund", {
      currency: "USD",
      payment_id: "ch_card333333333",
    });
    expect(res.error).toMatchObject({
      code: "BAD_INPUT",
      details: { reason: "CURRENCY_MISMATCH" },
    });
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
  });

  it("refunds in full with no body and an idempotency key", async () => {
    const { calls } = mockFetch([
      { path: `${BASE}/charges/ch_card333333333`, reply: () => cardPaid() },
      {
        method: "DELETE",
        path: `${BASE}/charges/ch_card333333333`,
        reply: () =>
          cardPaid({
            status: "canceled",
            canceled_amount: 10000,
            canceled_at: "2026-10-28T13:00:00Z",
            last_transaction: {
              ...cardPaid().last_transaction,
              id: "tran_cancel1",
              status: "refunded",
            },
          }),
      },
    ]);
    const res = await server.call("pagarme_refund", {
      currency: "brl",
      payment_id: "ch_card333333333",
    });
    expect(res.isError).toBe(false);
    expect(res.data.refund).toMatchObject({
      refundId: "tran_cancel1",
      status: "succeeded",
      amount: 100,
    });
    expect(res.data.refundableAfter).toBe(0);
    expect(res.data.note).toMatch(/card issuer/);
    const del = calls.find((c) => c.method === "DELETE");
    expect(del.body).toBeUndefined();
    expect(del.init.headers["idempotency-key"]).toMatch(/^hay-[0-9a-f]{40}$/);
  });

  it("sends a partial amount in cents and reports a Pix refund as pending", async () => {
    const paidPix = pixPending({ status: "paid", paid_amount: 19990, paid_at: iso(Date.now()) });
    const { calls } = mockFetch([
      { path: `${BASE}/charges/ch_pix1111111111`, reply: () => paidPix },
      {
        method: "DELETE",
        path: `${BASE}/charges/ch_pix1111111111`,
        reply: ({ body }) => ({
          ...paidPix,
          canceled_amount: body.amount,
          last_transaction: {
            ...paidPix.last_transaction,
            status: "pending_refund",
            updated_at: iso(Date.now()),
          },
        }),
      },
    ]);
    const res = await server.call("pagarme_refund", {
      currency: "BRL",
      payment_id: "ch_pix1111111111",
      amount: 50,
    });
    expect(calls.find((c) => c.method === "DELETE").body).toEqual({ amount: 5000 });
    expect(res.data.refund).toMatchObject({ status: "pending", amount: 50 });
    expect(res.data.note).toMatch(/do not say the money has arrived/);
    expect(res.data.refundableAfter).toBe(149.9);
  });

  it("refuses more than what is left, before calling the refund endpoint", async () => {
    const { calls } = mockFetch([
      {
        path: `${BASE}/charges/ch_card333333333`,
        reply: () =>
          cardPaid({
            canceled_amount: 6000,
            canceled_at: "2026-10-21T13:00:00Z",
            last_transaction: { ...cardPaid().last_transaction, status: "partial_refunded" },
          }),
      },
    ]);
    const res = await server.call("pagarme_refund", {
      currency: "BRL",
      payment_id: "ch_card333333333",
      amount: 50,
    });
    expect(res.error.code).toBe("PRECONDITION");
    expect(res.error.details).toMatchObject({ reason: "EXCEEDS_REFUNDABLE", refundable: 40 });
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
  });

  it("counts a pending refund as already refunded", async () => {
    mockFetch([
      {
        path: `${BASE}/charges/ch_bol2222222222`,
        // Boleto refund from the docs: charge "processing", transaction pending_refund.
        reply: () =>
          boletoPending({
            status: "processing",
            paid_amount: 2990,
            paid_at: "2023-07-03T16:23:58Z",
            last_transaction: { ...boletoPending().last_transaction, status: "pending_refund" },
          }),
      },
    ]);
    const res = await server.call("pagarme_refund", {
      currency: "BRL",
      payment_id: "ch_bol2222222222",
    });
    expect(res.error.details.reason).toBe("ALREADY_REFUNDED");
  });

  it("does not refund twice when the same refund was just requested", async () => {
    const { calls } = mockFetch([
      {
        path: `${BASE}/charges/ch_card333333333`,
        reply: () =>
          cardPaid({
            canceled_amount: 3000,
            canceled_at: iso(Date.now() - 60000),
            last_transaction: {
              ...cardPaid().last_transaction,
              id: "tran_r7",
              status: "partial_refunded",
            },
          }),
      },
    ]);
    const res = await server.call("pagarme_refund", {
      currency: "BRL",
      payment_id: "ch_card333333333",
      amount: 30,
    });
    expect(res.data.alreadyRequested).toBe(true);
    expect(res.data.refund.refundId).toBe("tran_r7");
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
  });

  it("refuses, without refunding, when another refund changed the total minutes ago", async () => {
    // R$ 20 then R$ 10 were refunded in the last minutes: Pagar.me shows only R$ 30 in total,
    // so a request for R$ 10 may be a retry of the second refund.
    const { calls } = mockFetch([
      {
        path: `${BASE}/charges/ch_card333333333`,
        reply: () =>
          cardPaid({
            canceled_amount: 3000,
            canceled_at: iso(Date.now() - 60000),
            last_transaction: { ...cardPaid().last_transaction, id: "tran_r8", status: "partial_refunded" },
          }),
      },
    ]);
    const res = await server.call("pagarme_refund", {
      currency: "BRL",
      payment_id: "ch_card333333333",
      amount: 10,
    });
    expect(res.error).toMatchObject({
      code: "PRECONDITION",
      details: { reason: "RECENT_REFUND_UNCLEAR", refundedAmount: 30, requestedAmount: 10 },
    });
    expect(res.error.message).toContain("pagarme_refund_status");
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
  });

  it("refuses unpaid and chargedback charges", async () => {
    mockFetch([
      { path: `${BASE}/charges/ch_pix1111111111`, reply: () => pixPending() },
      {
        path: `${BASE}/charges/ch_cb`,
        reply: () => cardPaid({ id: "ch_cb", status: "chargedback" }),
      },
    ]);
    expect(
      (await server.call("pagarme_refund", { currency: "BRL", payment_id: "ch_pix1111111111" }))
        .error.details.reason,
    ).toBe("NOT_PAID");
    expect(
      (await server.call("pagarme_refund", { currency: "BRL", payment_id: "ch_cb" })).error.details
        .reason,
    ).toBe("DISPUTE_OPEN");
  });

  it("calls a 5xx on the refund OUTCOME_UNKNOWN and does not retry it", async () => {
    const { calls } = mockFetch([
      { path: `${BASE}/charges/ch_card333333333`, reply: () => cardPaid() },
      {
        method: "DELETE",
        path: `${BASE}/charges/ch_card333333333`,
        reply: () => ({ status: 502, body: {} }),
      },
    ]);
    const res = await server.call("pagarme_refund", {
      currency: "BRL",
      payment_id: "ch_card333333333",
    });
    expect(res.error.code).toBe("OUTCOME_UNKNOWN");
    expect(calls.filter((c) => c.method === "DELETE")).toHaveLength(1);
  });

  it("passes Pagar.me's refusal through as a non-retryable error", async () => {
    mockFetch([
      { path: `${BASE}/charges/ch_card333333333`, reply: () => cardPaid() },
      {
        method: "DELETE",
        path: `${BASE}/charges/ch_card333333333`,
        reply: () => ({ status: 412, body: { message: "Charge can not be canceled." } }),
      },
    ]);
    const res = await server.call("pagarme_refund", {
      currency: "BRL",
      payment_id: "ch_card333333333",
    });
    expect(res.error.code).toBe("PROVIDER_REFUSED");
    expect(res.error.message).toMatch(/can not be canceled/);
  });
});

describe("pagarme_refund_status", () => {
  it("reports a partial card refund and a pending Pix refund honestly", async () => {
    mockFetch([
      {
        path: `${BASE}/charges/ch_card333333333`,
        reply: () =>
          cardPaid({
            canceled_amount: 4000,
            canceled_at: "2026-10-21T13:00:00Z",
            last_transaction: {
              ...cardPaid().last_transaction,
              id: "tran_r1",
              status: "partial_refunded",
            },
          }),
      },
      {
        path: `${BASE}/charges/ch_pix1111111111`,
        reply: () =>
          pixPending({
            status: "paid",
            paid_amount: 19990,
            last_transaction: { ...pixPending().last_transaction, status: "pending_refund" },
          }),
      },
    ]);
    const card = await server.call("pagarme_refund_status", { payment_id: "ch_card333333333" });
    expect(card.data).toMatchObject({
      paymentStatus: "partially_refunded",
      refundedAmount: 40,
      refundableAmount: 60,
    });
    expect(card.data.refunds[0]).toMatchObject({
      refundId: "tran_r1",
      status: "succeeded",
      amount: 40,
    });
    const pix = await server.call("pagarme_refund_status", { payment_id: "ch_pix1111111111" });
    expect(pix.data.paymentStatus).toBe("refunded");
    expect(pix.data.refunds[0].status).toBe("pending");
    expect(pix.data.refunds[0].note).toMatch(/by the bank/);
    expect(pix.text).not.toContain("000201");
  });

  it("says when there are no refunds", async () => {
    mockFetch([{ path: `${BASE}/charges/ch_card333333333`, reply: () => cardPaid() }]);
    const res = await server.call("pagarme_refund_status", { payment_id: "ch_card333333333" });
    expect(res.data.refunds).toEqual([]);
    expect(res.data.message).toMatch(/no refunds/);
  });

  it("normalises a fully refunded (cancelled after payment) and a never-paid cancelled charge", () => {
    expect(
      normalizePayment(cardPaid({ status: "canceled", canceled_amount: 10000 })),
    ).toMatchObject({
      status: "refunded",
      refundableAmount: 0,
      refundedAmount: 100,
    });
    expect(
      normalizePayment(pixPending({ status: "canceled", last_transaction: { status: "failed" } })),
    ).toMatchObject({ status: "cancelled", refundedAmount: 0, refunds: [] });
  });
});
