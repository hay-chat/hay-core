import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch, asVerified, AS_STAFF, ANONYMOUS } = require("./harness");
const { kiwifyRoutes, sale, daysAgo, BRUNO, CLUB } = require("./fixtures");
const { registerSalesTools } = require("../tools/sales");
const { resetToken, settings } = require("../lib/client");
const { resetProductCache } = require("../lib/products");
const { dayWindows } = require("../lib/sales");

process.env.KIWIFY_CLIENT_ID = "client-id";
process.env.KIWIFY_CLIENT_SECRET = "client-secret";
process.env.KIWIFY_ACCOUNT_ID = "acct-1";
settings.retryDelayMs = 0;

const AS_ANA = asVerified("ana@example.com");

let server;
beforeEach(() => {
  resetToken();
  resetProductCache();
  server = createFakeServer();
  registerSalesTools(server);
});

const salesCalls = (calls) => calls.filter((c) => c.path === "/v1/sales");

describe("dayWindows", () => {
  it("splits a period into 90-day windows, newest first, in São Paulo days", () => {
    const now = new Date("2026-12-07T02:00:00Z"); // 23:00 on 6 Dec in São Paulo
    expect(dayWindows(90, now)).toEqual([{ start: "2026-09-08", end: "2026-12-06" }]);
    const year = dayWindows(365, now);
    expect(year).toHaveLength(5);
    expect(year[1]).toEqual({ start: "2026-06-10", end: "2026-09-07" });
    expect(year[4]).toEqual({ start: "2025-12-07", end: "2025-12-11" });
  });
});

describe("kiwify_find_sales", () => {
  it("finds the verified buyer's sales with auth headers and full details", async () => {
    const { calls } = mockFetch(
      kiwifyRoutes({
        sales: [
          sale(),
          sale({ id: "s-bruno", reference: "BRU0001", customer: BRUNO }),
          sale({
            id: "s-card",
            reference: "CARD001",
            created_at: daysAgo(10),
            payment_method: "credit_card",
            card_type: "mastercard",
            card_last_digits: "1115",
            installments: 12,
            customer: { email: "ANA@example.com " },
          }),
        ],
      }),
    );
    const res = await server.call("kiwify_find_sales", {}, AS_ANA);
    expect(res.isError).toBe(false);
    expect(res.data.count).toBe(2);
    expect(res.data.sales.map((s) => s.orderCode)).toEqual(["9dAQA5a", "CARD001"]);
    const [pix, card] = res.data.sales;
    expect(pix).toMatchObject({
      status: "paid",
      paymentMethodLabel: "Pix",
      amount: 197,
      currency: "BRL",
      access: { hasAccess: true, source: "sale_status", loginEmail: "ana@example.com" },
      refund: { refundable: true, needsPixKey: false },
    });
    expect(card.card).toEqual({ brand: "mastercard", last4: "1115", rejectionReason: null });
    expect(res.data.summary).toContain("Curso de Fotografia (9dAQA5a): Paid, Pix, BRL 197.00");
    // Personal data the reply does not need never leaves the tool.
    expect(res.text).not.toContain("12345678909");
    expect(res.text).not.toContain("987654321");
    expect(res.text).not.toContain("Rua Um");

    const req = salesCalls(calls)[0];
    expect(req.headers.Authorization).toBe("Bearer tok-1");
    expect(req.headers["x-kiwify-account-id"]).toBe("acct-1");
    expect(req.query.get("view_full_sale_details")).toBe("true");
    expect(req.query.get("page_size")).toBe("100");
  });

  it("refuses a verified buyer asking for someone else's email", async () => {
    const { calls } = mockFetch(kiwifyRoutes());
    const res = await server.call("kiwify_find_sales", { email: "bruno@example.com" }, AS_ANA);
    expect(res.error.code).toBe("PRECONDITION");
    expect(salesCalls(calls)).toHaveLength(0);
  });

  it("refuses an unverified caller before calling Kiwify", async () => {
    const { calls } = mockFetch(kiwifyRoutes());
    const res = await server.call("kiwify_find_sales", { email: "ana@example.com" }, ANONYMOUS);
    expect(res.error.code).toBe("PRECONDITION");
    expect(calls).toHaveLength(0);
  });

  it("lets staff search by CPF with punctuation", async () => {
    mockFetch(kiwifyRoutes());
    const res = await server.call("kiwify_find_sales", { cpf: "123.456.789-09" }, AS_STAFF);
    expect(res.data.count).toBe(1);
    expect(res.data.sales[0].buyer).toEqual({ name: "Ana Souza", email: "ana@example.com" });
  });

  it("walks back several windows and pages when asked for older sales", async () => {
    const many = Array.from({ length: 150 }, (_, i) =>
      sale({ id: `s-${i}`, reference: `R${i}`, customer: BRUNO }),
    );
    const old = sale({ id: "s-old", reference: "OLD0001", created_at: daysAgo(200) });
    const { calls } = mockFetch(kiwifyRoutes({ sales: [...many, old] }));
    const res = await server.call(
      "kiwify_find_sales",
      { email: "ana@example.com", days: 365 },
      AS_STAFF,
    );
    expect(res.data.sales.map((s) => s.orderCode)).toEqual(["OLD0001"]);
    // 365 days = 5 windows: the newest has two pages of 100, the other four one each.
    expect(salesCalls(calls).map((c) => c.query.get("page_number"))).toEqual([
      "1",
      "2",
      "1",
      "1",
      "1",
      "1",
    ]);
  });

  it("says nothing was found and what to ask next", async () => {
    mockFetch(kiwifyRoutes({ sales: [] }));
    const res = await server.call("kiwify_find_sales", {}, AS_ANA);
    expect(res.data.found).toBe(false);
    expect(res.data.next).toContain("which email they used at checkout");
  });

  it("maps a rejected token that stays rejected to AUTH_FAILED", async () => {
    mockFetch(
      kiwifyRoutes({
        salesReply: () => ({
          status: 400,
          body: { error: "auth_error", message: "Invalid token" },
        }),
      }),
    );
    const res = await server.call("kiwify_find_sales", {}, AS_ANA);
    expect(res.error.code).toBe("AUTH_FAILED");
    expect(res.error.message).toContain("reconnected");
  });

  it("maps a persistent 429 to RATE_LIMITED after retrying", async () => {
    const { calls } = mockFetch(
      kiwifyRoutes({ salesReply: () => ({ status: 429, body: { message: "Too many requests" } }) }),
    );
    const res = await server.call("kiwify_find_sales", {}, AS_ANA);
    expect(res.error).toMatchObject({ code: "RATE_LIMITED", retryable: true });
    expect(salesCalls(calls)).toHaveLength(4);
  });
});

describe("kiwify_get_sale", () => {
  it("opens a sale by order code when the buyer's email matches", async () => {
    mockFetch(kiwifyRoutes());
    const res = await server.call("kiwify_get_sale", {
      order: "#9dAQA5a",
      email: " Ana@Example.com",
    });
    expect(res.isError).toBe(false);
    expect(res.data).toMatchObject({
      saleId: "aaaaaaaa-0000-4000-8000-000000000001",
      status: "paid",
    });
    expect(res.data.next).toContain("members area");
  });

  it("opens a sale by id with a matching CPF plus a matching phone", async () => {
    const { calls } = mockFetch(kiwifyRoutes());
    const res = await server.call("kiwify_get_sale", {
      order: "aaaaaaaa-0000-4000-8000-000000000001",
      cpf: "123.456.789-09",
      phone: "(11) 98765-4321",
    });
    expect(res.isError).toBe(false);
    expect(calls.map((c) => c.path)).toEqual([
      "/v1/oauth/token",
      "/v1/sales/aaaaaaaa-0000-4000-8000-000000000001",
    ]);
  });

  it("shares an unpaid boleto link with the verified buyer", async () => {
    mockFetch(
      kiwifyRoutes({
        sales: [
          sale({
            status: "waiting_payment",
            payment_method: "boleto",
            boleto_url: "https://boleto.example/123",
            approved_date: null,
          }),
        ],
      }),
    );
    const res = await server.call("kiwify_get_sale", { order: "9dAQA5a" }, AS_ANA);
    expect(res.data).toMatchObject({
      boletoUrl: "https://boleto.example/123",
      access: { hasAccess: false },
      refund: { refundable: false, reason: "it has not been paid" },
    });
    expect(res.data.next).toContain("boleto link");
  });

  it("reports Parcelado access as Kiwify gives it", async () => {
    mockFetch(
      kiwifyRoutes({
        sales: [
          sale({
            scheduled_installment: {
              id: "plan-x",
              status: "overdue",
              installment_number: 2,
              installment_quantity: 12,
              next_charge_date: "2027-01-10",
              installment_amount: 10000,
              total_amount: 120000,
              customer_access: { has_access: false },
            },
          }),
        ],
      }),
    );
    const res = await server.call("kiwify_get_sale", { order: "9dAQA5a" }, AS_ANA);
    expect(res.data.access).toMatchObject({ hasAccess: false, source: "kiwify" });
    expect(res.data.installmentPlan).toMatchObject({
      status: "overdue",
      installment: 2,
      of: 12,
      installmentAmount: 100,
    });
  });

  it("asks an anonymous visitor for an email or phone before calling Kiwify", async () => {
    const { calls } = mockFetch(kiwifyRoutes());
    for (const args of [{ order: "x" }, { order: "x", cpf: "98765432100" }]) {
      for (const tool of ["kiwify_get_sale", "kiwify_refund_sale"]) {
        const res = await server.call(tool, args);
        expect(res.error.details.reason).toBe("IDENTITY_REQUIRED");
      }
    }
    expect(calls).toHaveLength(0);
  });

  it("asks for the buyer's email before opening a sale for an anonymous visitor", async () => {
    mockFetch(kiwifyRoutes());
    const res = await server.call("kiwify_get_sale", { order: "9dAQA5a" });
    expect(res.error.code).toBe("PRECONDITION");
    expect(res.error.details.reason).toBe("IDENTITY_REQUIRED");
  });

  it("shares nothing when the email does not match", async () => {
    mockFetch(kiwifyRoutes());
    const res = await server.call("kiwify_get_sale", {
      order: "9dAQA5a",
      email: "bruno@example.com",
    });
    expect(res.error.details.reason).toBe("IDENTITY_MISMATCH");
    expect(res.text).not.toContain("Ana");
  });

  it("never opens a sale on a matching CPF alone (a CPF is not proof)", async () => {
    mockFetch(kiwifyRoutes());
    const res = await server.call("kiwify_get_sale", { order: "9dAQA5a", cpf: "123.456.789-09" });
    expect(res.error.details.reason).toBe("IDENTITY_REQUIRED");
    expect(res.text).not.toContain("Ana");
    const wrongEmail = await server.call("kiwify_get_sale", {
      order: "9dAQA5a",
      cpf: "123.456.789-09",
      email: "bruno@example.com",
    });
    expect(wrongEmail.error.details.reason).toBe("IDENTITY_MISMATCH");
  });

  it("refuses a wrong CPF even with the right email", async () => {
    mockFetch(kiwifyRoutes());
    const res = await server.call("kiwify_get_sale", {
      order: "9dAQA5a",
      cpf: "98765432100",
      email: "ana@example.com",
    });
    expect(res.error.details.reason).toBe("IDENTITY_MISMATCH");
  });

  it("refuses a wrong CPF", async () => {
    mockFetch(kiwifyRoutes());
    const res = await server.call("kiwify_get_sale", {
      order: "9dAQA5a",
      email: "ana@example.com",
      cpf: "98765432100",
    });
    expect(res.error.details.reason).toBe("IDENTITY_MISMATCH");
  });

  it("does not let a verified buyer open another buyer's sale", async () => {
    mockFetch(kiwifyRoutes({ sales: [sale({ customer: BRUNO })] }));
    const res = await server.call("kiwify_get_sale", { order: "9dAQA5a" }, AS_ANA);
    expect(res.error.code).toBe("PRECONDITION");
  });

  it.each([
    ["an anonymous visitor", { email: "bruno@example.com" }, ANONYMOUS],
    [
      "an anonymous visitor with a CPF",
      { email: "bruno@example.com", cpf: "98765432100" },
      ANONYMOUS,
    ],
    ["a verified buyer", {}, asVerified("bruno@example.com")],
  ])("answers %s the same for an unknown order and another's sale", async (_who, given, who) => {
    mockFetch(kiwifyRoutes());
    const known = await server.call("kiwify_get_sale", { order: "9dAQA5a", ...given }, who);
    expect(known.error.code).toBe("PRECONDITION");
    for (const order of ["NOPE123", "bbbbbbbb-0000-4000-8000-000000000009"]) {
      const unknown = await server.call("kiwify_get_sale", { order, ...given }, who);
      expect(unknown.error).toEqual(known.error);
    }
  });

  it("returns NOT_FOUND to staff for an unknown order code and an unknown id", async () => {
    mockFetch(kiwifyRoutes());
    const byCode = await server.call("kiwify_get_sale", { order: "NOPE123" }, AS_STAFF);
    expect(byCode.error.code).toBe("NOT_FOUND");
    expect(byCode.error.message).toContain("kiwify_find_sales");
    const byId = await server.call(
      "kiwify_get_sale",
      { order: "bbbbbbbb-0000-4000-8000-000000000009" },
      AS_STAFF,
    );
    expect(byId.error.code).toBe("NOT_FOUND");
  });
});

describe("kiwify_get_subscription", () => {
  const clubCharge = (n, overrides) =>
    sale({
      id: `club-${n}`,
      reference: `CLB000${n}`,
      product: CLUB,
      created_at: daysAgo(n * 30 + 1),
      approved_date: daysAgo(n * 30 + 1),
      payment_method: "credit_card",
      payment: { charge_amount: 2990, charge_currency: "BRL" },
      ...overrides,
    });

  it("works out the subscription state from the charges and adds Parcelado plans", async () => {
    mockFetch(
      kiwifyRoutes({
        sales: [
          sale(),
          clubCharge(0, { status: "refused", approved_date: null }),
          clubCharge(1),
          clubCharge(2),
        ],
        plans: [
          {
            id: "pl-1",
            status: "active",
            payment_method: "credit_card",
            installment_quantity: 12,
            installments: { paid: 3, total: 12 },
            next_charge_date: "2027-01-10",
            customer_access: { has_access: true },
            product: { id: "prod-mentoria", name: "Mentoria" },
            customer: { name: "Ana Souza", email: "ana@example.com" },
          },
          {
            id: "pl-2",
            status: "active",
            product: { id: "x", name: "Outro" },
            customer: { name: "Ana Maria", email: "anamaria@example.com" },
          },
        ],
      }),
    );
    const res = await server.call("kiwify_get_subscription", {}, AS_ANA);
    expect(res.isError).toBe(false);
    expect(res.data.subscriptions).toHaveLength(1);
    expect(res.data.subscriptions[0]).toMatchObject({
      product: "Clube do Livro",
      state: "renewal_not_paid",
      latestCharge: { orderCode: "CLB0000", status: "refused" },
      paidCharges: 2,
      plans: [{ name: "Mensal", frequency: "monthly", price: 29.9 }],
    });
    expect(res.data.installmentPlans).toEqual([
      expect.objectContaining({
        planId: "pl-1",
        installmentsPaid: 3,
        installments: 12,
        hasAccess: true,
      }),
    ]);
    expect(res.data.note).toContain("does not say whether a subscription was cancelled");
  });

  it("still answers when the key cannot read Parcelado plans", async () => {
    mockFetch(
      kiwifyRoutes({
        sales: [clubCharge(1)],
        plansReply: () => ({ status: 403, body: { message: "forbidden" } }),
      }),
    );
    const res = await server.call("kiwify_get_subscription", {}, AS_ANA);
    expect(res.data.subscriptions[0].state).toBe("last_charge_paid");
    expect(res.data.installmentPlansNote).toContain("scheduled_installments");
  });

  it("says when the buyer has no subscription", async () => {
    mockFetch(kiwifyRoutes());
    const res = await server.call("kiwify_get_subscription", {}, AS_ANA);
    expect(res.data.found).toBe(false);
  });
});
