/**
 * Iugu contract tools + second copy against a mocked API (no real account).
 */
import { createRequire } from "node:module";
import { describe, it, expect, beforeEach, afterEach } from "vitest";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch } = require("./harness");
const { registerAll } = require("../index");
const {
  normalizeInvoice,
  candidateReferences,
  normalizeDueDate,
  todayInBrazil,
  addDays,
} = require("../lib/invoices");
const { assertPaymentShape } = require("@hay/plugin-sdk/payment-provider");
const f = require("./fixtures");

const TOKEN = "TEST_TOKEN_0123456789ABCDEF";
const INVOICE_PATH = `/v1/invoices/${f.INVOICE_ID}`;
const VERIFIED = { trust: "verified", source: "webchat", email: "ana@example.com" };
const STRANGER = { trust: "verified", source: "webchat", email: "eve@example.com" };
const STAFF = { trust: "staff" };

let server;
let savedToken;

beforeEach(() => {
  savedToken = process.env.IUGU_API_TOKEN;
  process.env.IUGU_API_TOKEN = TOKEN;
  server = createFakeServer();
  registerAll(server);
});

afterEach(() => {
  if (savedToken === undefined) delete process.env.IUGU_API_TOKEN;
  else process.env.IUGU_API_TOKEN = savedToken;
});

const invoiceRoute = (inv) => ({ path: INVOICE_PATH, reply: () => inv });
const customerRoute = (c = f.customer()) => ({ path: `/v1/customers/${c.id}`, reply: () => c });
const posts = (calls) => calls.filter((c) => c.method !== "GET");

describe("normalizeInvoice", () => {
  it("maps Iugu statuses and methods onto the contract", () => {
    const cases = [
      [f.invoice(), "pending", "other"],
      [f.invoice({ status: "expired" }), "cancelled", "other"],
      [f.invoice({ status: "canceled", payable_with: "pix" }), "cancelled", "pix"],
      [f.paidPix(), "paid", "pix"],
      [f.paidCard(), "paid", "card"],
      [f.paidBoleto(), "paid", "boleto"],
      [f.paidCard({ refunded_cents: 4000 }), "partially_refunded", "card"],
      [f.paidPix({ status: "refunded", refunded_cents: 15000 }), "refunded", "pix"],
      [f.paidCard({ status: "in_protest" }), "in_dispute", "card"],
      [f.invoice({ status: "in_analysis", credit_card_last_4: "1111" }), "authorized", "card"],
      [
        f.paidPix({
          payment_method: null,
          variables: [{ variable: "payment_method", value: "iugu_pix" }],
        }),
        "paid",
        "pix",
      ],
    ];
    for (const [inv, status, method] of cases) {
      const p = normalizeInvoice(inv);
      expect(assertPaymentShape(p)).toEqual([]);
      expect([p.status, p.method]).toEqual([status, method]);
    }
  });

  it("computes refundable amounts: card remainder, Pix nothing after a refund, boleto nothing", () => {
    expect(normalizeInvoice(f.paidCard({ refunded_cents: 4000 })).refundableAmount).toBe(60);
    expect(normalizeInvoice(f.paidPix()).refundableAmount).toBe(150);
    expect(normalizeInvoice(f.paidBoleto()).refundableAmount).toBe(0);
    expect(normalizeInvoice(f.paidPix({ status: "externally_paid" })).refundableAmount).toBe(0);
  });

  it("never carries payer data, links or codes", () => {
    const text = JSON.stringify(normalizeInvoice(f.invoice()));
    for (const leak of [
      "checkout.iugu.com",
      f.PIX_TEXT,
      "40192025",
      "24971563792",
      "Rua Um",
      "ana@example.com",
      f.CUSTOMER_ID,
    ]) {
      expect(text).not.toContain(leak);
    }
  });

  it("builds lookups from invoice ids and order ids", () => {
    expect(
      candidateReferences({ paymentIds: [`${f.INVOICE_ID.toLowerCase()}, WC-9`], orderId: "#77" }),
    ).toEqual({ ids: [f.INVOICE_ID], references: ["WC-9", "77"] });
  });

  it("reads due dates as customers type them", () => {
    expect(normalizeDueDate("2026-12-20")).toBe("2026-12-20");
    expect(normalizeDueDate("5/1/2027")).toBe("2027-01-05");
    expect(normalizeDueDate("31/02/2027")).toBe(null);
    expect(normalizeDueDate("amanhã")).toBe(null);
  });
});

describe("iugu_get_payment", () => {
  it("returns the contract shape and authenticates with HTTP Basic", async () => {
    const { calls } = mockFetch([invoiceRoute(f.invoice())]);
    const res = await server.call("iugu_get_payment", { invoice_id: f.INVOICE_ID.toLowerCase() });
    expect(assertPaymentShape(res.data)).toEqual([]);
    expect(res.data).toMatchObject({
      paymentId: f.INVOICE_ID,
      status: "pending",
      amount: 150,
      currency: "BRL",
    });
    expect(res.text).not.toContain("checkout.iugu.com");
    expect(calls[0].url.origin).toBe("https://api.iugu.com");
    expect(calls[0].init.headers.Authorization).toBe(
      `Basic ${Buffer.from(`${TOKEN}:`).toString("base64")}`,
    );
    expect(calls[0].url.search).not.toContain(TOKEN);
    expect(calls[0].init.body).toBeUndefined();
  });

  it("rejects something that is not an Iugu id before calling the API", async () => {
    const { calls } = mockFetch([]);
    await expect(server.call("iugu_get_payment", { invoice_id: "pay_123" })).rejects.toThrow();
    expect(calls).toHaveLength(0);
  });

  it("maps 401 to AUTH_FAILED, 404 to NOT_FOUND and 429 to RATE_LIMITED", async () => {
    const id = (n) => `${String(n).repeat(32)}`.slice(0, 32);
    mockFetch([
      {
        path: `/v1/invoices/${id(1)}`,
        reply: () => ({ status: 401, body: { errors: "Unauthorized" } }),
      },
      {
        path: `/v1/invoices/${id(2)}`,
        reply: () => ({ status: 404, body: { errors: "Invoice Not Found" } }),
      },
      {
        path: `/v1/invoices/${id(3)}`,
        reply: () => ({
          status: 429,
          body: { errors: "Too many requests" },
          headers: { "Retry-After": "60" },
        }),
      },
    ]);
    const r401 = await server.call("iugu_get_payment", { invoice_id: id(1) });
    expect(r401.error.code).toBe("AUTH_FAILED");
    expect(r401.error.message).toMatch(/API token/);
    expect(r401.error.message).not.toContain(TOKEN);
    expect((await server.call("iugu_get_payment", { invoice_id: id(2) })).error.code).toBe(
      "NOT_FOUND",
    );
    expect((await server.call("iugu_get_payment", { invoice_id: id(3) })).error.code).toBe(
      "RATE_LIMITED",
    );
  });

  it("retries a GET after a 5xx, then answers", async () => {
    let n = 0;
    const { calls } = mockFetch([
      { path: INVOICE_PATH, reply: () => (++n === 1 ? { status: 502, body: null } : f.invoice()) },
    ]);
    const res = await server.call("iugu_get_payment", { invoice_id: f.INVOICE_ID });
    expect(res.isError).toBe(false);
    expect(calls).toHaveLength(2);
  });

  it("says AUTH_FAILED without calling Iugu when no token is configured", async () => {
    delete process.env.IUGU_API_TOKEN;
    const { calls } = mockFetch([]);
    expect((await server.call("iugu_get_payment", { invoice_id: f.INVOICE_ID })).error.code).toBe(
      "AUTH_FAILED",
    );
    expect(calls).toHaveLength(0);
  });
});

describe("iugu_find_payments", () => {
  it("fetches invoice ids directly and searches references by order id and external id", async () => {
    const other = f.paidPix({ id: f.NEW_INVOICE_ID });
    const { calls } = mockFetch([
      invoiceRoute(f.invoice()),
      {
        path: "/v1/resource_search",
        reply: ({ query }) =>
          query.get("query_field") === "order_id" && query.get("value") === "77"
            ? { referenceable_id: other.id, referenceable_type: "Invoice", resource: other }
            : { status: 404, body: { errors: "Not Found" } },
      },
    ]);
    const res = await server.call("iugu_find_payments", {
      payment_ids: [f.INVOICE_ID],
      order_id: "#77",
    });
    expect(res.data.found).toBe(true);
    expect(res.data.payments.map((p) => p.paymentId).sort()).toEqual(
      [f.INVOICE_ID, f.NEW_INVOICE_ID].sort(),
    );
    for (const p of res.data.payments) expect(assertPaymentShape(p)).toEqual([]);
    expect(calls.filter((c) => c.path === "/v1/resource_search")).toHaveLength(2);
  });

  it("returns found=false when nothing matches, and BAD_INPUT with nothing to search", async () => {
    mockFetch([
      {
        path: "/v1/resource_search",
        reply: () => ({ status: 400, body: { errors: "Not Found" } }),
      },
    ]);
    expect((await server.call("iugu_find_payments", { order_id: "999" })).data.found).toBe(false);
    expect((await server.call("iugu_find_payments", {})).error.code).toBe("BAD_INPUT");
  });
});

describe("iugu_resend_payment", () => {
  it("returns the Pix code, boleto line and link once the typed email matches the invoice", async () => {
    mockFetch([invoiceRoute(f.invoice()), customerRoute()]);
    const res = await server.call("iugu_resend_payment", {
      invoice_id: f.INVOICE_ID,
      email: " ANA@example.com ",
    });
    expect(res.data).toMatchObject({
      found: true,
      matchedBy: "email",
      pixCopyPaste: f.PIX_TEXT,
      boletoLine: "40192025089200000000700002008647710390000000376",
      paymentUrl: f.invoice().secure_url,
    });
  });

  it("accepts the payer's phone in any format", async () => {
    mockFetch([
      invoiceRoute(f.invoice({ email: "other@example.com" })),
      customerRoute(f.customer({ email: "other@example.com" })),
    ]);
    const res = await server.call("iugu_resend_payment", {
      invoice_id: f.INVOICE_ID,
      phone: "+55 (11) 98765-4321",
    });
    expect(res.data).toMatchObject({ found: true, matchedBy: "phone" });
  });

  it("serves the verified owner without asking, and staff", async () => {
    mockFetch([invoiceRoute(f.invoice()), customerRoute()]);
    expect(
      (await server.call("iugu_resend_payment", { invoice_id: f.INVOICE_ID }, VERIFIED)).data
        .matchedBy,
    ).toBe("verified");
    expect(
      (await server.call("iugu_resend_payment", { invoice_id: f.INVOICE_ID }, STAFF)).data
        .matchedBy,
    ).toBe("staff");
  });

  it("refuses without identity or on a mismatch, leaking nothing from the record", async () => {
    mockFetch([invoiceRoute(f.invoice()), customerRoute()]);
    const none = await server.call("iugu_resend_payment", { invoice_id: f.INVOICE_ID });
    expect(none.error.details.reason).toBe("IDENTITY_REQUIRED");
    const wrong = await server.call(
      "iugu_resend_payment",
      { invoice_id: f.INVOICE_ID, email: "eve@example.com" },
      STRANGER,
    );
    expect(wrong.error.code).toBe("PRECONDITION");
    expect(wrong.error.details.reason).toBe("IDENTITY_MISMATCH");
    for (const leak of [f.PIX_TEXT, "ana@example.com", "Ana Souza", "9876"])
      expect(wrong.text).not.toContain(leak);
  });

  it("returns found=false for paid and expired invoices, pointing to a second copy", async () => {
    mockFetch([invoiceRoute(f.invoice({ status: "expired" })), customerRoute()]);
    const res = await server.call("iugu_resend_payment", {
      invoice_id: f.INVOICE_ID,
      email: "ana@example.com",
    });
    expect(res.data.found).toBe(false);
    expect(res.data.message).toMatch(/iugu_duplicate_invoice/);
    expect(res.text).not.toContain(f.PIX_TEXT);

    mockFetch([invoiceRoute(f.paidPix()), customerRoute()]);
    const paid = await server.call("iugu_resend_payment", {
      invoice_id: f.INVOICE_ID,
      email: "ana@example.com",
    });
    expect(paid.data).toMatchObject({ found: false, message: "This invoice is already paid." });
  });
});

describe("iugu_duplicate_invoice", () => {
  const dueIn = (days) => addDays(todayInBrazil(), days);
  const dupRoute = (reply) => ({ method: "POST", path: `${INVOICE_PATH}/duplicate`, reply });

  it("issues a second copy for the verified owner, keeping fines and discounts", async () => {
    const { calls } = mockFetch([
      invoiceRoute(f.invoice({ status: "expired" })),
      customerRoute(),
      dupRoute(({ body }) => f.invoice({ id: f.NEW_INVOICE_ID, due_date: body.due_date })),
    ]);
    const res = await server.call(
      "iugu_duplicate_invoice",
      { invoice_id: f.INVOICE_ID, due_date: dueIn(5) },
      VERIFIED,
    );
    expect(res.isError).toBe(false);
    expect(res.data).toMatchObject({
      created: true,
      originalInvoiceId: f.INVOICE_ID,
      pixCopyPaste: f.PIX_TEXT,
    });
    expect(res.data.invoice).toMatchObject({ paymentId: f.NEW_INVOICE_ID, dueDate: dueIn(5) });
    expect(posts(calls)[0].body).toEqual({
      due_date: dueIn(5),
      current_fines_option: true,
      keep_early_payment_discount: true,
    });
  });

  it("refuses an unverified caller even with the right email, and never posts", async () => {
    const { calls } = mockFetch([
      invoiceRoute(f.invoice()),
      customerRoute(),
      dupRoute(() => f.invoice()),
    ]);
    const res = await server.call("iugu_duplicate_invoice", {
      invoice_id: f.INVOICE_ID,
      due_date: dueIn(3),
    });
    expect(res.error.details.reason).toBe("IDENTITY_REQUIRED");
    const other = await server.call(
      "iugu_duplicate_invoice",
      { invoice_id: f.INVOICE_ID, due_date: dueIn(3) },
      STRANGER,
    );
    expect(other.error.details.reason).toBe("IDENTITY_MISMATCH");
    expect(posts(calls)).toHaveLength(0);
  });

  it("refuses past or far dates, paid or cancelled invoices, and expired subscription invoices", async () => {
    const { calls } = mockFetch([
      invoiceRoute(f.paidPix()),
      customerRoute(),
      dupRoute(() => f.invoice()),
    ]);
    expect(
      (
        await server.call(
          "iugu_duplicate_invoice",
          { invoice_id: f.INVOICE_ID, due_date: "2020-01-01" },
          STAFF,
        )
      ).error.code,
    ).toBe("BAD_INPUT");
    expect(
      (
        await server.call(
          "iugu_duplicate_invoice",
          { invoice_id: f.INVOICE_ID, due_date: dueIn(45) },
          STAFF,
        )
      ).error.details.reason,
    ).toBe("DUE_DATE_TOO_FAR");
    expect(
      (
        await server.call(
          "iugu_duplicate_invoice",
          { invoice_id: f.INVOICE_ID, due_date: dueIn(3) },
          STAFF,
        )
      ).error.details.reason,
    ).toBe("NOT_DUPLICABLE");
    mockFetch([
      invoiceRoute(f.invoice({ status: "expired", subscription_id: f.SUBSCRIPTION_ID })),
      dupRoute(() => f.invoice()),
    ]);
    expect(
      (
        await server.call(
          "iugu_duplicate_invoice",
          { invoice_id: f.INVOICE_ID, due_date: dueIn(3) },
          STAFF,
        )
      ).error.details.reason,
    ).toBe("NOT_DUPLICABLE");
    expect(posts(calls)).toHaveLength(0);
  });

  it("does not replay the POST after a 5xx and reports OUTCOME_UNKNOWN", async () => {
    const { calls } = mockFetch([
      invoiceRoute(f.invoice()),
      dupRoute(() => ({ status: 503, body: null })),
    ]);
    const res = await server.call(
      "iugu_duplicate_invoice",
      { invoice_id: f.INVOICE_ID, due_date: dueIn(3) },
      STAFF,
    );
    expect(res.error.code).toBe("OUTCOME_UNKNOWN");
    expect(posts(calls)).toHaveLength(1);
  });

  it("passes Iugu's own refusal through as PROVIDER_REFUSED", async () => {
    mockFetch([
      invoiceRoute(f.invoice()),
      dupRoute(() => ({
        status: 422,
        body: { errors: { due_date: "não pode estar no passado" } },
      })),
    ]);
    const res = await server.call(
      "iugu_duplicate_invoice",
      { invoice_id: f.INVOICE_ID, due_date: dueIn(3) },
      STAFF,
    );
    expect(res.error.code).toBe("PROVIDER_REFUSED");
    expect(res.error.message).toMatch(/due_date: não pode estar no passado/);
  });
});

describe("iugu_refund", () => {
  const refundRoute = (reply) => ({ method: "POST", path: `${INVOICE_PATH}/refund`, reply });
  const refund = (args, who = VERIFIED) =>
    server.call("iugu_refund", { invoice_id: f.INVOICE_ID, currency: "BRL", ...args }, who);

  it("refunds a Pix invoice in full for its verified payer", async () => {
    const { calls } = mockFetch([
      invoiceRoute(f.paidPix()),
      customerRoute(),
      refundRoute(() =>
        f.paidPix({
          status: "refunded",
          refunded_cents: 15000,
          refunded_at_iso: new Date().toISOString(),
          pix: { end_to_end_refund_id: "D999" },
        }),
      ),
    ]);
    const res = await refund({});
    expect(res.isError).toBe(false);
    expect(res.data.refund).toMatchObject({ status: "succeeded", amount: 150, refundId: "D999" });
    expect(res.data.note).toMatch(/Pix/);
    expect(posts(calls)[0].body).toEqual({});
  });

  it("refunds part of a card invoice and sends the amount in cents", async () => {
    const { calls } = mockFetch([
      invoiceRoute(f.paidCard()),
      refundRoute(() =>
        f.paidCard({ refunded_cents: 2550, refunded_at_iso: new Date().toISOString() }),
      ),
    ]);
    const res = await refund({ amount: 25.5 }, STAFF);
    expect(res.data).toMatchObject({ method: "card", refundableAfter: 74.5 });
    expect(res.data.refund.amount).toBe(25.5);
    expect(res.data.note).toMatch(/card issuer/);
    expect(posts(calls)[0].body).toEqual({ partial_value_refund_cents: 2550 });
  });

  it("refuses partial Pix, boleto, over-refunds, unpaid and disputed invoices before posting", async () => {
    const cases = [
      [f.paidPix(), { amount: 50 }, "PARTIAL_NOT_SUPPORTED"],
      [f.paidBoleto(), {}, "METHOD_NOT_REFUNDABLE"],
      [f.paidCard({ refunded_cents: 9000 }), { amount: 20 }, "EXCEEDS_REFUNDABLE"],
      [f.invoice(), {}, "NOT_PAID"],
      [f.paidCard({ status: "in_protest" }), {}, "DISPUTE_OPEN"],
      [f.paidPix({ status: "refunded", refunded_cents: 15000 }), {}, "ALREADY_REFUNDED"],
      [f.paidPix({ status: "externally_paid" }), {}, "PAID_OUTSIDE_IUGU"],
      [f.paidPix({ paid_at: f.iso(Date.now() - 100 * f.DAY) }), {}, "REFUND_WINDOW_PASSED"],
      [f.paidPix({ payment_method: null, pix: {} }), {}, "METHOD_UNKNOWN"],
    ];
    for (const [inv, args, reason] of cases) {
      const { calls } = mockFetch([invoiceRoute(inv), refundRoute(() => inv)]);
      const res = await refund(args, STAFF);
      expect([reason, res.error?.details?.reason]).toEqual([reason, reason]);
      expect(posts(calls)).toHaveLength(0);
    }
  });

  it("only refunds for staff or the verified customer of the invoice", async () => {
    const { calls } = mockFetch([
      invoiceRoute(f.paidPix()),
      customerRoute(),
      refundRoute(() => f.paidPix()),
    ]);
    expect((await refund({}, { trust: "none" })).error.details.reason).toBe("IDENTITY_REQUIRED");
    expect((await refund({}, STRANGER)).error.details.reason).toBe("IDENTITY_MISMATCH");
    expect(posts(calls)).toHaveLength(0);
  });

  it("does not refund twice for the same amount right after a refund", async () => {
    const { calls } = mockFetch([
      invoiceRoute(f.paidCard({ refunded_cents: 2000, refunded_at_iso: new Date().toISOString() })),
      refundRoute(() => f.paidCard()),
    ]);
    const res = await refund({ amount: 20 }, STAFF);
    expect(res.data.alreadyRequested).toBe(true);
    expect(posts(calls)).toHaveLength(0);
  });

  it("holds back a different amount right after a refund: Iugu keeps only a running total", async () => {
    // Two partial refunds of R$ 20 make a total of R$ 40, so a repeat of R$ 20
    // no longer equals the total; the recent refund still blocks it.
    const { calls } = mockFetch([
      invoiceRoute(f.paidCard({ refunded_cents: 4000, refunded_at_iso: new Date().toISOString() })),
      refundRoute(() => f.paidCard()),
    ]);
    const res = await refund({ amount: 20 }, STAFF);
    expect(res.error).toMatchObject({
      code: "PRECONDITION",
      details: { reason: "RECENT_REFUND", refundedAmount: 40 },
    });
    expect(posts(calls)).toHaveLength(0);
  });

  it("allows a further partial card refund once the last one is older than the window", async () => {
    const { calls } = mockFetch([
      invoiceRoute(
        f.paidCard({ refunded_cents: 2000, refunded_at_iso: f.iso(Date.now() - 60 * 60 * 1000) }),
      ),
      refundRoute(() => f.paidCard({ refunded_cents: 4000, refunded_at_iso: new Date().toISOString() })),
    ]);
    const res = await refund({ amount: 20 }, STAFF);
    expect(res.isError).toBe(false);
    expect(posts(calls)).toHaveLength(1);
  });

  it("refuses another currency, and maps a timeout on the POST to OUTCOME_UNKNOWN without retrying", async () => {
    const { calls } = mockFetch([invoiceRoute(f.paidPix())]);
    expect((await refund({ currency: "USD" }, STAFF)).error.details.reason).toBe(
      "CURRENCY_MISMATCH",
    );
    expect(calls).toHaveLength(0);

    let posted = 0;
    mockFetch([
      invoiceRoute(f.paidPix()),
      refundRoute(() => {
        posted += 1;
        throw new Error("socket hang up");
      }),
    ]);
    const res = await refund({}, STAFF);
    expect(res.error.code).toBe("OUTCOME_UNKNOWN");
    expect(res.error.message).toMatch(/Check/);
    expect(posted).toBe(1);
  });

  it("passes Iugu's no-balance refusal through as PROVIDER_REFUSED", async () => {
    mockFetch([
      invoiceRoute(f.paidPix()),
      refundRoute(() => ({ status: 400, body: { errors: "Sem saldo disponível para reembolso" } })),
    ]);
    const res = await refund({}, STAFF);
    expect(res.error.code).toBe("PROVIDER_REFUSED");
    expect(res.error.message).toMatch(/Sem saldo/);
  });
});

describe("iugu_refund_status", () => {
  it("reports the recorded refund with a note, or none", async () => {
    mockFetch([
      invoiceRoute(
        f.paidCard({ refunded_cents: 4000, refunded_at_iso: "2026-12-01T10:00:00-03:00" }),
      ),
    ]);
    const res = await server.call("iugu_refund_status", { invoice_id: f.INVOICE_ID });
    expect(res.data).toMatchObject({ paymentStatus: "partially_refunded", refundedAmount: 40 });
    expect(res.data.refunds[0]).toMatchObject({
      status: "succeeded",
      amount: 40,
      createdAt: "2026-12-01T10:00:00-03:00",
    });
    expect(res.data.refunds[0].note).toMatch(/card issuer/);

    mockFetch([invoiceRoute(f.paidPix())]);
    expect(
      (await server.call("iugu_refund_status", { invoice_id: f.INVOICE_ID })).data.message,
    ).toBe("This invoice has no refunds.");
  });
});
