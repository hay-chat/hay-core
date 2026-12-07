import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch, asVerified, AS_STAFF, ANONYMOUS } = require("./harness");
const { eduzzRoutes, sale, BRUNO, CLUB, daysAgo } = require("./fixtures");
const { registerPurchaseTools } = require("../tools/purchases");
const { resetToken, settings } = require("../lib/client");

process.env.EDUZZ_CLIENT_ID = "client-id";
process.env.EDUZZ_CLIENT_SECRET = "client-secret";
settings.retryDelayMs = 0;

const AS_ANA = asVerified("ana@example.com");

let server;
beforeEach(() => {
  resetToken();
  server = createFakeServer();
  registerPurchaseTools(server);
});

const PII = ["123.456.789-09", "12345678909", "98765", "Rua Um", "01000-000"];
const expectNoPii = (text) => {
  for (const value of PII) expect(text).not.toContain(value);
  expect(text).not.toMatch(/"document"|"phone"|"address"/);
};

describe("eduzz_find_purchases", () => {
  it("searches the verified buyer's own email and summarises the purchases", async () => {
    const { calls } = mockFetch(
      eduzzRoutes({
        sales: [
          sale(),
          sale({ id: "84512378", product: CLUB, createdAt: daysAgo(1), status: "waitingPayment", paidAt: null,
            payment: { method: "bankslip", detail: "bankslip", link: "https://chk.eduzz.com/boleto/1" } }),
          sale({ id: "99999999", buyer: BRUNO }),
        ],
      }),
    );
    const res = await server.call("eduzz_find_purchases", {}, AS_ANA);
    expect(res.isError).toBe(false);
    expect(res.data.count).toBe(2);
    expect(res.data.purchases.map((p) => p.transaction)).toEqual(["84512378", "84512377"]);
    expect(res.data.purchases[0]).toMatchObject({
      paymentMethodLabel: "Boleto",
      paymentLink: "https://chk.eduzz.com/boleto/1",
      statusLabel: "Waiting for payment",
    });
    expect(res.data.purchases[1]).toMatchObject({
      paymentMethodLabel: "Pix",
      amount: 497,
      currency: "BRL",
      refund: { state: "none", daysSincePayment: 3 },
    });
    expect(res.data.purchases[1].paymentLink).toBeUndefined();
    expect(res.data.summary).toContain("Curso de Marketing Digital (84512377): Paid, Pix, BRL 497.00");
    const salesCall = calls.find((c) => c.path === "/myeduzz/v1/sales");
    expect(salesCall.query.get("buyerEmail")).toBe("ana@example.com");
    expect(salesCall.query.get("startDate")).toBeTruthy();
    expect(salesCall.query.get("endDate")).toBeTruthy();
    expectNoPii(res.text);
  });

  it("refuses a verified buyer asking for someone else's email", async () => {
    const { calls } = mockFetch(eduzzRoutes());
    const res = await server.call("eduzz_find_purchases", { email: "bruno@example.com" }, AS_ANA);
    expect(res.error.code).toBe("PRECONDITION");
    expect(calls.filter((c) => c.path === "/myeduzz/v1/sales")).toHaveLength(0);
  });

  it("refuses an anonymous visitor", async () => {
    mockFetch(eduzzRoutes());
    const res = await server.call("eduzz_find_purchases", { email: "ana@example.com" }, ANONYMOUS);
    expect(res.error.code).toBe("PRECONDITION");
  });

  it("lets staff search by CPF and maps a status word", async () => {
    const { calls } = mockFetch(eduzzRoutes());
    const res = await server.call("eduzz_find_purchases", { cpf: "123.456.789-09", status: "Pago" }, AS_STAFF);
    expect(res.data.count).toBe(1);
    const q = calls.find((c) => c.path === "/myeduzz/v1/sales").query;
    expect(q.get("buyerDocument")).toBe("12345678909");
    expect(q.get("status")).toBe("paid");
    expect(q.get("buyerEmail")).toBeNull();
  });

  it("filters by product name, accents and case ignored", async () => {
    mockFetch(eduzzRoutes({ sales: [sale(), sale({ id: "84512379", product: CLUB })] }));
    const res = await server.call("eduzz_find_purchases", { product: "LEITURA" }, AS_ANA);
    expect(res.data.purchases.map((p) => p.transaction)).toEqual(["84512379"]);
  });

  it("says nothing was found and what to ask next", async () => {
    mockFetch(eduzzRoutes({ sales: [] }));
    const res = await server.call("eduzz_find_purchases", {}, AS_ANA);
    expect(res.data).toMatchObject({ found: false, count: 0 });
    expect(res.data.next).toContain("which email");
  });

  it("maps a rate limit to RATE_LIMITED", async () => {
    mockFetch([
      { method: "POST", path: "/oauth/token", reply: () => ({ access_token: "t" }) },
      { path: "/myeduzz/v1/sales", reply: () => ({ status: 429, body: { message: "slow down" } }) },
    ]);
    const res = await server.call("eduzz_find_purchases", {}, AS_ANA);
    expect(res.error.code).toBe("RATE_LIMITED");
  });

  it("maps rejected credentials to AUTH_FAILED", async () => {
    mockFetch([{ method: "POST", path: "/oauth/token", reply: () => ({ status: 404, body: { message: "Aplicação não encontrada" } }) }]);
    const res = await server.call("eduzz_find_purchases", {}, AS_ANA);
    expect(res.error.code).toBe("AUTH_FAILED");
  });
});

describe("eduzz_get_purchase", () => {
  it("opens the verified buyer's sale by its number, with # and spaces", async () => {
    const { calls } = mockFetch(eduzzRoutes());
    const res = await server.call("eduzz_get_purchase", { transaction: " #84512377 " }, AS_ANA);
    expect(res.isError).toBe(false);
    expect(res.data).toMatchObject({ transaction: "84512377", status: "paid", buyer: { email: "ana@example.com" } });
    expect(res.data.next).toContain("cannot refund");
    expect(calls.map((c) => c.path)).toEqual(["/oauth/token", "/myeduzz/v1/sales/84512377"]);
    expectNoPii(res.text);
  });

  it("opens a sale for an unverified buyer whose email matches", async () => {
    mockFetch(eduzzRoutes());
    const res = await server.call("eduzz_get_purchase", { transaction: "84512377", email: " Ana@Example.com " }, ANONYMOUS);
    expect(res.isError).toBe(false);
  });

  it("never opens a sale for a CPF alone, and checks a CPF given with a matching email", async () => {
    mockFetch(eduzzRoutes());
    const cpfOnly = await server.call("eduzz_get_purchase", { transaction: "84512377", cpf: "12345678909" }, ANONYMOUS);
    expect(cpfOnly.error).toMatchObject({ code: "PRECONDITION", details: { reason: "IDENTITY_REQUIRED" } });
    expect(cpfOnly.text).not.toContain("Ana");
    expect(cpfOnly.text).not.toMatch(/paymentLink|https:/);

    const both = await server.call(
      "eduzz_get_purchase",
      { transaction: "84512377", email: "ana@example.com", cpf: "123.456.789-09" },
      ANONYMOUS,
    );
    expect(both.isError).toBe(false);

    const wrongCpf = await server.call(
      "eduzz_get_purchase",
      { transaction: "84512377", email: "ana@example.com", cpf: "98765432100" },
      ANONYMOUS,
    );
    expect(wrongCpf.error).toMatchObject({ code: "PRECONDITION", details: { reason: "IDENTITY_MISMATCH" } });
    expect(wrongCpf.text).not.toContain("Ana");
  });

  it("asks for an identity when an unverified buyer gives none", async () => {
    mockFetch(eduzzRoutes());
    const res = await server.call("eduzz_get_purchase", { transaction: "84512377" }, ANONYMOUS);
    expect(res.error).toMatchObject({ code: "PRECONDITION", details: { reason: "IDENTITY_REQUIRED" } });
  });

  it("reveals nothing when the identity does not match", async () => {
    mockFetch(eduzzRoutes());
    for (const args of [{ email: "bruno@example.com" }, { email: "bruno@example.com", cpf: "12345678909" }]) {
      const res = await server.call("eduzz_get_purchase", { transaction: "84512377", ...args }, ANONYMOUS);
      expect(res.error).toMatchObject({ code: "PRECONDITION", details: { reason: "IDENTITY_MISMATCH" } });
      expect(res.text).not.toContain("Ana");
      expect(res.text).not.toContain("ana@example.com");
    }
  });

  it("refuses another buyer's sale for a verified buyer", async () => {
    mockFetch(eduzzRoutes({ sales: [sale({ buyer: BRUNO })] }));
    const res = await server.call("eduzz_get_purchase", { transaction: "84512377" }, AS_ANA);
    expect(res.error.code).toBe("PRECONDITION");
  });

  it("explains a requested refund", async () => {
    mockFetch(
      eduzzRoutes({
        sales: [
          sale({
            status: "waitingRefund",
            payment: { method: "creditCard", detail: "visaCreditCard" },
            installments: 3,
            refund: { type: "common", value: { currency: "BRL", value: 497 }, requestedAt: daysAgo(1), motive: "Não gostei" },
          }),
        ],
      }),
    );
    const res = await server.call("eduzz_get_purchase", { transaction: "84512377" }, AS_ANA);
    expect(res.data).toMatchObject({
      paymentMethodLabel: "Visa",
      installments: 3,
      refund: { state: "requested", amount: 497, reason: "Não gostei" },
    });
    expect(res.data.next).toContain("Do not say the money has arrived");
  });

  it("returns NOT_FOUND for an unknown number and BAD_INPUT for no number", async () => {
    mockFetch(eduzzRoutes());
    const missing = await server.call("eduzz_get_purchase", { transaction: "11112222" }, AS_ANA);
    expect(missing.error.code).toBe("NOT_FOUND");
    expect(missing.error.message).toContain("eduzz_find_purchases");
    const bad = await server.call("eduzz_get_purchase", { transaction: "abc" }, AS_ANA);
    expect(bad.error.code).toBe("BAD_INPUT");
  });

  it("maps a 5xx on read to PROVIDER_DOWN", async () => {
    mockFetch([
      { method: "POST", path: "/oauth/token", reply: () => ({ access_token: "t" }) },
      { path: /^\/myeduzz\/v1\/sales\/\d+$/, reply: () => ({ status: 502, body: {} }) },
    ]);
    const res = await server.call("eduzz_get_purchase", { transaction: "84512377" }, AS_ANA);
    expect(res.error.code).toBe("PROVIDER_DOWN");
  });
});
