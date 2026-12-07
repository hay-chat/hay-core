/**
 * Asaas contract tools + create charge against a mocked API (no real account).
 */
import { createRequire } from "node:module";
import { describe, it, expect, beforeEach, afterEach } from "vitest";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch } = require("./harness");
const { registerAll } = require("../index");
const { normalizePayment, candidateReferences } = require("../lib/payments");
const { normalizeDueDate, todayInBrazil } = require("../tools/payments");
const { assertPaymentShape } = require("@hay/plugin-sdk/payment-provider");
const f = require("./fixtures");

let server;
const saved = {};

beforeEach(() => {
  for (const k of ["ASAAS_API_KEY", "ASAAS_SANDBOX"]) saved[k] = process.env[k];
  process.env.ASAAS_API_KEY = "$aact_prod_test-key";
  process.env.ASAAS_SANDBOX = "false";
  server = createFakeServer();
  registerAll(server);
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

/** GET /v3/payments/{id}/refunds, the list asaas_refund bounds against. */
const refundsRoute = (id, refunds = () => []) => ({
  path: `/v3/payments/${id}/refunds`,
  reply: () => f.list(refunds() || []),
});

const customerRoute = (c = f.customer()) => ({
  path: `/v3/customers/${c.id}`,
  reply: () => c,
});

describe("normalizePayment", () => {
  it("maps Asaas statuses onto the contract", () => {
    const cases = [
      [{ status: "PENDING" }, "pending"],
      [{ status: "OVERDUE" }, "pending"],
      [{ status: "RECEIVED" }, "paid"],
      [{ status: "CONFIRMED", billingType: "CREDIT_CARD" }, "paid"],
      [{ status: "REFUNDED" }, "refunded"],
      [{ status: "CHARGEBACK_DISPUTE" }, "in_dispute"],
      [{ status: "PENDING", deleted: true }, "cancelled"],
      [
        { status: "RECEIVED", refunds: [{ status: "PENDING", value: 50, dateCreated: "2026-12-01 10:00:00" }] },
        "partially_refunded",
      ],
      [
        { status: "RECEIVED", refunds: [{ status: "CANCELLED", value: 150, dateCreated: "2026-12-01 10:00:00" }] },
        "paid",
      ],
    ];
    for (const [overrides, status] of cases) {
      const p = normalizePayment(f.payment(overrides));
      expect(assertPaymentShape(p)).toEqual([]);
      expect(p.status).toBe(status);
    }
  });

  it("counts pending refunds as refunded, reads Brasília times with their offset", () => {
    const p = normalizePayment(
      f.paidPix({ refunds: [{ status: "PENDING", value: 50, dateCreated: "2026-12-01 10:28:40" }] }),
    );
    expect(p).toMatchObject({ refundedAmount: 50, refundableAmount: 100, currency: "BRL" });
    expect(p.refunds[0]).toMatchObject({ status: "pending", createdAt: "2026-12-01T10:28:40-03:00" });
  });

  it("builds lookups from charge ids and order ids", () => {
    expect(candidateReferences({ paymentIds: ["pay_1, pay_2", "WC-9"], orderId: "#77" })).toEqual({
      ids: ["pay_1", "pay_2"],
      externalReferences: ["WC-9", "77"],
    });
  });

  it("reads due dates as customers type them", () => {
    expect(normalizeDueDate("2026-12-20")).toBe("2026-12-20");
    expect(normalizeDueDate("5/1/2027")).toBe("2027-01-05");
    expect(normalizeDueDate("amanhã")).toBe(null);
  });
});

describe("asaas_get_payment", () => {
  it("returns the contract shape without codes and sends the access_token header", async () => {
    const { calls } = mockFetch([{ path: "/v3/payments/pay_080225913252", reply: () => f.payment() }]);
    const res = await server.call("asaas_get_payment", { payment_id: "pay_080225913252" });
    expect(assertPaymentShape(res.data)).toEqual([]);
    expect(res.data).toMatchObject({ status: "pending", method: "pix", amount: 150, currency: "BRL" });
    expect(res.text).not.toContain("asaas.com/i/");
    expect(calls[0].url.origin).toBe("https://api.asaas.com");
    expect(calls[0].init.headers.access_token).toBe("$aact_prod_test-key");
    expect(calls[0].init.headers["User-Agent"]).toBeTruthy();
    expect(calls[0].init.body).toBeUndefined();
  });

  it("uses the sandbox host when ASAAS_SANDBOX is on", async () => {
    process.env.ASAAS_SANDBOX = "true";
    const { calls } = mockFetch([{ path: /\/v3\/payments\//, reply: () => f.payment() }]);
    await server.call("asaas_get_payment", { payment_id: "pay_080225913252" });
    expect(calls[0].url.origin).toBe("https://api-sandbox.asaas.com");
  });

  it("maps 401 to AUTH_FAILED, 404 to NOT_FOUND and 429 to RATE_LIMITED", async () => {
    mockFetch([
      {
        path: "/v3/payments/pay_401",
        reply: () => ({ status: 401, body: { errors: [{ code: "invalid_access_token", description: "A chave de API fornecida é inválida" }] } }),
      },
      { path: "/v3/payments/pay_404", reply: () => ({ status: 404, body: null }) },
      {
        path: "/v3/payments/pay_429",
        reply: () => ({ status: 429, body: { errors: [] }, headers: { "RateLimit-Reset": "60" } }),
      },
    ]);
    expect((await server.call("asaas_get_payment", { payment_id: "pay_401" })).error.code).toBe("AUTH_FAILED");
    expect((await server.call("asaas_get_payment", { payment_id: "pay_404" })).error.code).toBe("NOT_FOUND");
    const limited = await server.call("asaas_get_payment", { payment_id: "pay_429" });
    expect(limited.error.code).toBe("RATE_LIMITED");
    expect(limited.error.retryable).toBe(true);
  });

  it("retries a GET after a 5xx, then reports PROVIDER_DOWN", async () => {
    let n = 0;
    const { calls } = mockFetch([
      { path: "/v3/payments/pay_1", reply: () => (++n < 2 ? { status: 502, body: null } : f.payment({ id: "pay_1" })) },
      { path: "/v3/payments/pay_2", reply: () => ({ status: 503, body: null }) },
    ]);
    expect((await server.call("asaas_get_payment", { payment_id: "pay_1" })).isError).toBe(false);
    const down = await server.call("asaas_get_payment", { payment_id: "pay_2" });
    expect(down.error.code).toBe("PROVIDER_DOWN");
    expect(calls.filter((c) => c.path === "/v3/payments/pay_2")).toHaveLength(3);
  });

  it("refuses an id that is not an Asaas charge id", async () => {
    await expect(server.call("asaas_get_payment", { payment_id: "12345" })).rejects.toThrow();
  });
});

describe("asaas_find_payments", () => {
  it("fetches charge ids, skips unknown ids, and searches order references", async () => {
    const { calls } = mockFetch([
      { path: "/v3/payments/pay_111", reply: () => f.paidPix() },
      { path: "/v3/payments/pay_999", reply: () => ({ status: 404, body: null }) },
      {
        path: "/v3/payments",
        reply: ({ query }) =>
          f.list(query.get("externalReference") === "ORDER-123" ? [f.payment()] : []),
      },
    ]);
    const res = await server.call("asaas_find_payments", {
      payment_ids: ["pay_111", "pay_999"],
      order_id: "ORDER-123",
    });
    expect(res.data.found).toBe(true);
    expect(res.data.payments.map((p) => p.paymentId).sort()).toEqual(["pay_080225913252", "pay_111"]);
    expect(calls.filter((c) => c.path === "/v3/payments").map((c) => c.query.get("externalReference"))).toEqual([
      "ORDER-123",
    ]);
  });

  it("needs something to look up", async () => {
    mockFetch([]);
    expect((await server.call("asaas_find_payments", {})).error.code).toBe("BAD_INPUT");
  });
});

describe("asaas_resend_payment (identity-gated second copy)", () => {
  it("returns the Pix code and invoice link once the email matches", async () => {
    const { calls } = mockFetch([
      { path: "/v3/payments/pay_080225913252", reply: () => f.payment() },
      customerRoute(),
      {
        path: "/v3/payments/pay_080225913252/pixQrCode",
        reply: () => ({ encodedImage: "iVBOR=", payload: f.PIX_PAYLOAD, expirationDate: "2099-01-01 23:59:59" }),
      },
    ]);
    const res = await server.call("asaas_resend_payment", {
      payment_id: "pay_080225913252",
      email: " ana@example.com ",
    });
    expect(res.data).toMatchObject({ found: true, matchedBy: "email", method: "pix" });
    expect(res.data.pixCopyPaste).toBe(f.PIX_PAYLOAD);
    expect(res.data.pixExpiresAt).toBe("2099-01-01T23:59:59-03:00");
    expect(res.data.paymentUrl).toMatch(/^https:\/\/www\.asaas\.com\//);
    expect(res.data.boletoLine).toBe(null);
    expect(calls.some((c) => c.path.endsWith("/identificationField"))).toBe(false);
  });

  it("returns the boleto line and PDF of an overdue boleto that can still be paid, by phone", async () => {
    mockFetch([
      {
        path: "/v3/payments/pay_444",
        reply: () =>
          f.payment({ id: "pay_444", billingType: "BOLETO", status: "OVERDUE", bankSlipUrl: "https://www.asaas.com/b/pdf/444" }),
      },
      customerRoute(),
      {
        path: "/v3/payments/pay_444/identificationField",
        reply: () => ({ identificationField: "00190000090275928800021932978170187890000005000", nossoNumero: "6543", barCode: "x" }),
      },
    ]);
    const res = await server.call("asaas_resend_payment", { payment_id: "pay_444", phone: "+55 (11) 98765-4321" });
    expect(res.data).toMatchObject({ found: true, matchedBy: "phone", overdue: true, method: "boleto" });
    expect(res.data.boletoLine).toMatch(/^0019/);
    expect(res.data.boletoPdfUrl).toBe("https://www.asaas.com/b/pdf/444");
  });

  it("lets the customer core verified through without asking again", async () => {
    mockFetch([
      { path: "/v3/payments/pay_080225913252", reply: () => f.payment() },
      customerRoute(),
      { path: /pixQrCode$/, reply: () => ({ payload: f.PIX_PAYLOAD, expirationDate: "2099-01-01 23:59:59" }) },
    ]);
    const res = await server.call(
      "asaas_resend_payment",
      { payment_id: "pay_080225913252" },
      { trust: "verified", email: "financeiro@example.com" },
    );
    expect(res.data).toMatchObject({ found: true, matchedBy: "verified" });
  });

  it("returns nothing on a mismatch or without identity", async () => {
    mockFetch([{ path: "/v3/payments/pay_080225913252", reply: () => f.payment() }, customerRoute()]);
    const mismatch = await server.call("asaas_resend_payment", {
      payment_id: "pay_080225913252",
      email: "someone@else.com",
    });
    expect(mismatch.error.details.reason).toBe("IDENTITY_MISMATCH");
    expect(mismatch.text).not.toContain("000201");
    const none = await server.call("asaas_resend_payment", { payment_id: "pay_080225913252" });
    expect(none.error.code).toBe("BAD_INPUT");
  });

  it("sends nothing for a paid charge, an expired Pix or a dead overdue boleto", async () => {
    const { calls } = mockFetch([
      { path: "/v3/payments/pay_111", reply: () => f.paidPix() },
      { path: "/v3/payments/pay_080225913252", reply: () => f.payment() },
      { path: /pay_080225913252\/pixQrCode$/, reply: () => ({ payload: f.PIX_PAYLOAD, expirationDate: "2020-01-01 23:59:59" }) },
      {
        path: "/v3/payments/pay_555",
        reply: () => f.payment({ id: "pay_555", billingType: "BOLETO", status: "OVERDUE", canBePaidAfterDueDate: false }),
      },
      customerRoute(),
    ]);
    const paid = await server.call("asaas_resend_payment", { payment_id: "pay_111", email: "ana@example.com" });
    expect(paid.data).toMatchObject({ found: false, message: "This charge is already paid." });
    // An expired Pix still has the invoice page, which lets the customer pay.
    const expired = await server.call("asaas_resend_payment", { payment_id: "pay_080225913252", email: "ana@example.com" });
    expect(expired.data.pixCopyPaste).toBe(null);
    expect(expired.data.paymentUrl).toBeTruthy();
    const dead = await server.call("asaas_resend_payment", { payment_id: "pay_555", email: "ana@example.com" });
    expect(dead.data).toMatchObject({ found: false, overdue: true });
    expect(calls.some((c) => c.path.includes("pay_555/identificationField"))).toBe(false);
  });
});

describe("asaas_refund", () => {
  it("refunds part of a Pix charge with a reference, never a second time", async () => {
    let refunds = null;
    const { calls } = mockFetch([
      { path: "/v3/payments/pay_111", reply: () => f.paidPix({ refunds }) },
      refundsRoute("pay_111", () => refunds),
      {
        method: "POST",
        path: "/v3/payments/pay_111/refund",
        reply: ({ body }) => {
          refunds = [{ status: "PENDING", value: body.value, description: body.description, dateCreated: f.brDateTime(Date.now()) }];
          return f.paidPix({ refunds });
        },
      },
    ]);
    const res = await server.call("asaas_refund", {
      payment_id: "pay_111",
      amount: 50,
      currency: "brl",
      reason: "Aula cancelada",
    });
    expect(res.data.refund).toMatchObject({ status: "pending", amount: 50 });
    expect(res.data.refundableAfter).toBe(100);
    expect(res.data.note).toMatch(/do not say the money has arrived/);
    const post = calls.find((c) => c.method === "POST");
    expect(post.body.value).toBe(50);
    expect(post.body.description).toMatch(/^Aula cancelada \(ref [0-9a-f]{16}\)$/);

    const again = await server.call("asaas_refund", { payment_id: "pay_111", amount: 50, currency: "BRL" });
    expect(again.data.alreadyRequested).toBe(true);
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
  });

  it("sends a full card refund without a value", async () => {
    const { calls } = mockFetch([
      { path: "/v3/payments/pay_222", reply: () => f.paidCard() },
      refundsRoute("pay_222"),
      {
        method: "POST",
        path: "/v3/payments/pay_222/refund",
        reply: ({ body }) =>
          f.paidCard({ status: "REFUNDED", refunds: [{ status: "DONE", value: 100, description: body.description, dateCreated: "2026-12-01 10:00:00" }] }),
      },
    ]);
    const res = await server.call("asaas_refund", { payment_id: "pay_222", currency: "BRL" });
    expect(res.data.refund.status).toBe("succeeded");
    expect(res.data.note).toMatch(/card issuer/);
    expect(calls.find((c) => c.method === "POST").body.value).toBeUndefined();
  });

  const boletoRoutes = () => [
    { path: "/v3/payments/pay_333", reply: () => f.paidBoleto() },
    refundsRoute("pay_333"),
    customerRoute(),
    {
      method: "POST",
      path: "/v3/payments/pay_333/bankSlip/refund",
      reply: () => ({ requestUrl: "https://www.asaas.com/r/333" }),
    },
  ];

  it("starts a full boleto refund and returns the link to the verified payer; refuses a partial one", async () => {
    const { calls } = mockFetch(boletoRoutes());
    const verified = { trust: "verified", email: "ana@example.com" };
    const partial = await server.call("asaas_refund", { payment_id: "pay_333", amount: 50, currency: "BRL" }, verified);
    expect(partial.error.details.reason).toBe("PARTIAL_NOT_SUPPORTED");
    expect(calls.some((c) => c.method === "POST")).toBe(false);

    const full = await server.call("asaas_refund", { payment_id: "pay_333", currency: "BRL" }, verified);
    expect(full.data).toMatchObject({ customerActionUrl: "https://www.asaas.com/r/333", refund: { status: "pending" } });
    const staff = await server.call("asaas_refund", { payment_id: "pay_333", currency: "BRL" }, { trust: "staff" });
    expect(staff.data.customerActionUrl).toBe("https://www.asaas.com/r/333");
  });

  it("never starts a boleto refund or returns its bank-details link for an unverified or other caller", async () => {
    const { calls } = mockFetch(boletoRoutes());
    for (const caller of [undefined, { trust: "verified", email: "bob@example.com" }]) {
      const res = await server.call("asaas_refund", { payment_id: "pay_333", currency: "BRL" }, caller);
      expect(res.error.details.reason).toBe("IDENTITY_REQUIRED");
      expect(res.text).not.toContain("asaas.com/r/333");
    }
    expect(calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("bounds the refund by the /refunds list, not the refunds on the charge GET", async () => {
    // The single-charge GET shows no refunds, but the list has R$ 100 already refunded.
    const { calls } = mockFetch([
      { path: "/v3/payments/pay_111", reply: () => f.paidPix({ refunds: null }) },
      refundsRoute("pay_111", () => [{ status: "DONE", value: 100, dateCreated: "2026-11-01 10:00:00", description: "x" }]),
    ]);
    const over = await server.call("asaas_refund", { payment_id: "pay_111", amount: 60, currency: "BRL" });
    expect(over.error.details.reason).toBe("EXCEEDS_REFUNDABLE");
    expect(calls.some((c) => c.path === "/v3/payments/pay_111/refunds")).toBe(true);
    expect(calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("refuses over the refundable amount, unpaid, cash and disputed charges without posting", async () => {
    const { calls } = mockFetch([
      { path: "/v3/payments/pay_111", reply: () => f.paidPix() },
      { path: "/v3/payments/pay_080225913252", reply: () => f.payment() },
      { path: "/v3/payments/pay_cash", reply: () => f.paidPix({ id: "pay_cash", status: "RECEIVED_IN_CASH" }) },
      { path: "/v3/payments/pay_cb", reply: () => f.paidCard({ id: "pay_cb", status: "CHARGEBACK_REQUESTED" }) },
      { path: /^\/v3\/payments\/pay_\w+\/refunds$/, reply: () => f.list([]) },
    ]);
    const over = await server.call("asaas_refund", { payment_id: "pay_111", amount: 151, currency: "BRL" });
    expect(over.error.details.reason).toBe("EXCEEDS_REFUNDABLE");
    const unpaid = await server.call("asaas_refund", { payment_id: "pay_080225913252", currency: "BRL" });
    expect(unpaid.error.details.reason).toBe("NOT_PAID");
    const cash = await server.call("asaas_refund", { payment_id: "pay_cash", currency: "BRL" });
    expect(cash.error.message).toMatch(/outside Asaas/);
    const disputed = await server.call("asaas_refund", { payment_id: "pay_cb", currency: "BRL" });
    expect(disputed.error.details.reason).toBe("DISPUTE_OPEN");
    const usd = await server.call("asaas_refund", { payment_id: "pay_111", currency: "USD" });
    expect(usd.error.details.reason).toBe("CURRENCY_MISMATCH");
    expect(calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("does not replay a refund POST after a 5xx: OUTCOME_UNKNOWN", async () => {
    const { calls } = mockFetch([
      { path: "/v3/payments/pay_111", reply: () => f.paidPix() },
      refundsRoute("pay_111"),
      { method: "POST", path: "/v3/payments/pay_111/refund", reply: () => ({ status: 500, body: null }) },
    ]);
    const res = await server.call("asaas_refund", { payment_id: "pay_111", currency: "BRL" });
    expect(res.error.code).toBe("OUTCOME_UNKNOWN");
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
  });

  it("passes the provider's reason through on a 400 (e.g. balance too low)", async () => {
    mockFetch([
      { path: "/v3/payments/pay_111", reply: () => f.paidPix() },
      refundsRoute("pay_111"),
      {
        method: "POST",
        path: "/v3/payments/pay_111/refund",
        reply: () => ({ status: 400, body: { errors: [{ code: "invalid_action", description: "Saldo insuficiente para estornar." }] } }),
      },
    ]);
    const res = await server.call("asaas_refund", { payment_id: "pay_111", currency: "BRL" });
    expect(res.error.code).toBe("BAD_INPUT");
    expect(res.error.message).toMatch(/Saldo insuficiente/);
  });
});

describe("asaas_refund_status", () => {
  it("reports each refund with a note and its receipt", async () => {
    mockFetch([
      { path: "/v3/payments/pay_111", reply: () => f.paidPix() },
      {
        path: "/v3/payments/pay_111/refunds",
        reply: () =>
          f.list([
            { status: "DONE", value: 20, dateCreated: "2026-12-01 10:00:00", transactionReceiptUrl: "https://www.asaas.com/comprovantes/1" },
            { status: "PENDING", value: 30, dateCreated: "2026-12-02 10:00:00" },
          ]),
      },
    ]);
    const res = await server.call("asaas_refund_status", { payment_id: "pay_111" });
    expect(res.data.paymentStatus).toBe("partially_refunded");
    expect(res.data.refundedAmount).toBe(50);
    expect(res.data.refunds.map((r) => r.status)).toEqual(["succeeded", "pending"]);
    expect(res.data.refunds[0].receiptUrl).toMatch(/comprovantes/);
    expect(res.data.refunds[1].note).toMatch(/being processed/);
  });

  it("says when there are no refunds", async () => {
    mockFetch([
      { path: "/v3/payments/pay_111", reply: () => f.paidPix() },
      { path: "/v3/payments/pay_111/refunds", reply: () => f.list([]) },
    ]);
    const res = await server.call("asaas_refund_status", { payment_id: "pay_111" });
    expect(res.data.message).toBe("This charge has no refunds.");
  });
});

describe("asaas_create_charge", () => {
  const args = {
    cpf_cnpj: "249.715.637-92",
    email: "ana@example.com",
    amount: 89.9,
    billing_type: "pix",
    due_date: "2099-01-15",
    description: "Aula avulsa",
    external_reference: "BOOK-7",
  };

  it("finds the customer, checks the reference, then creates the charge", async () => {
    const { calls } = mockFetch([
      { path: "/v3/customers", reply: () => f.list([f.customer()]) },
      { path: "/v3/payments", reply: () => f.list([]) },
      {
        method: "POST",
        path: "/v3/payments",
        reply: ({ body }) => f.payment({ id: "pay_new", ...body, status: "PENDING" }),
      },
    ]);
    const res = await server.call("asaas_create_charge", args);
    expect(res.data.created).toBe(true);
    expect(res.data.paymentUrl).toMatch(/^https:\/\//);
    expect(calls[0].query.get("cpfCnpj")).toBe("24971563792");
    expect(calls[1].query.get("externalReference")).toBe("BOOK-7");
    expect(calls[2].body).toEqual({
      customer: "cus_000005219613",
      billingType: "PIX",
      value: 89.9,
      dueDate: "2099-01-15",
      description: "Aula avulsa",
      externalReference: "BOOK-7",
    });
  });

  it("caps the charge description shown to the payer", async () => {
    const { calls } = mockFetch([]);
    await expect(server.call("asaas_create_charge", { ...args, description: "x".repeat(101) })).rejects.toThrow();
    expect(calls).toHaveLength(0);
  });

  it("returns the existing charge for the same reference and amount instead of a second one", async () => {
    const { calls } = mockFetch([
      { path: "/v3/customers", reply: () => f.list([f.customer()]) },
      { path: "/v3/payments", reply: () => f.list([f.payment({ value: 89.9, externalReference: "BOOK-7" })]) },
    ]);
    const res = await server.call("asaas_create_charge", args);
    expect(res.data).toMatchObject({ created: false, alreadyExisted: true });
    expect(calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("refuses without a matching identity, a past due date, or an unknown customer", async () => {
    const { calls } = mockFetch([
      { path: "/v3/customers", reply: ({ query }) => f.list(query.get("cpfCnpj") === "24971563792" ? [f.customer()] : []) },
    ]);
    const mismatch = await server.call("asaas_create_charge", { ...args, email: "x@y.com" });
    expect(mismatch.error.details.reason).toBe("IDENTITY_MISMATCH");
    const past = await server.call("asaas_create_charge", { ...args, due_date: "2020-01-01" });
    expect(past.error.code).toBe("BAD_INPUT");
    const unknown = await server.call("asaas_create_charge", { ...args, cpf_cnpj: "11144477735" });
    expect(unknown.error.code).toBe("NOT_FOUND");
    expect(calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("does not replay the create after a timeout", async () => {
    const { calls, fetchMock } = mockFetch([
      { path: "/v3/customers", reply: () => f.list([f.customer()]) },
      { path: "/v3/payments", reply: () => f.list([]) },
    ]);
    global.fetch = async (url, init = {}) => {
      if ((init.method || "GET") === "POST") {
        calls.push({ method: "POST" });
        throw new Error("timeout");
      }
      return fetchMock(url, init);
    };
    const res = await server.call("asaas_create_charge", args);
    expect(res.error.code).toBe("OUTCOME_UNKNOWN");
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
  });

  it("defaults the due date to today in Brazil", () => {
    expect(todayInBrazil(new Date("2026-12-08T02:00:00Z"))).toBe("2026-12-07");
  });
});
