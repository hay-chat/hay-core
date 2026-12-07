import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch, asVerified } = require("./harness");
const { kiwifyRoutes, sale, BRUNO } = require("./fixtures");
const { registerSalesTools } = require("../tools/sales");
const { resetToken, settings } = require("../lib/client");

process.env.KIWIFY_CLIENT_ID = "client-id";
process.env.KIWIFY_CLIENT_SECRET = "client-secret";
process.env.KIWIFY_ACCOUNT_ID = "acct-1";
settings.retryDelayMs = 0;

const AS_ANA = asVerified("ana@example.com");
const SALE_ID = "aaaaaaaa-0000-4000-8000-000000000001";
const REFUND_PATH = `/v1/sales/${SALE_ID}/refund`;

let server;
beforeEach(() => {
  resetToken();
  server = createFakeServer();
  registerSalesTools(server);
});

const refundCalls = (calls) => calls.filter((c) => c.method === "POST" && c.path === REFUND_PATH);

describe("kiwify_refund_sale", () => {
  it("re-reads the sale, then refunds a paid Pix sale without a body", async () => {
    const { calls } = mockFetch(kiwifyRoutes());
    const res = await server.call("kiwify_refund_sale", { order: "9dAQA5a" }, AS_ANA);
    expect(res.isError).toBe(false);
    expect(res.data).toMatchObject({ status: "REFUND_REQUESTED", amount: 197, currency: "BRL" });
    expect(res.data.summary).toBe(
      "Kiwify accepted the refund of BRL 197.00 for Curso de Fotografia (order 9dAQA5a).",
    );
    expect(res.data.note).toContain("loses access");
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "POST /v1/oauth/token",
      "GET /v1/sales",
      `GET /v1/sales/${SALE_ID}`,
      `POST ${REFUND_PATH}`,
    ]);
    expect(refundCalls(calls)[0].body).toBeUndefined();
  });

  it("asks for a Pix key on a boleto sale and refunds to it once given", async () => {
    const routes = kiwifyRoutes({ sales: [sale({ payment_method: "boleto" })] });
    const first = mockFetch(routes);
    const asked = await server.call("kiwify_refund_sale", { order: "9dAQA5a" }, AS_ANA);
    expect(asked.error).toMatchObject({ code: "BAD_INPUT", details: { reason: "PIX_KEY_REQUIRED" } });
    expect(refundCalls(first.calls)).toHaveLength(0);

    const second = mockFetch(routes);
    const done = await server.call(
      "kiwify_refund_sale",
      { order: "9dAQA5a", pix_key: " ana@example.com " },
      AS_ANA,
    );
    expect(done.isError).toBe(false);
    expect(refundCalls(second.calls)[0].body).toEqual({ pixKey: "ana@example.com" });
    expect(done.data.refundPixKeyType).toBe("email");
  });

  it.each([
    ["123.456.789-09", "12345678909"],
    ["(11) 98765-4321", "+5511987654321"],
    ["+55 11 98765 4321", "+5511987654321"],
  ])("refunds a boleto sale to the buyer's own key %s", async (given, sent) => {
    const { calls } = mockFetch(kiwifyRoutes({ sales: [sale({ payment_method: "boleto" })] }));
    const res = await server.call("kiwify_refund_sale", { order: "9dAQA5a", pix_key: given }, AS_ANA);
    expect(res.isError).toBe(false);
    expect(refundCalls(calls)[0].body).toEqual({ pixKey: sent });
  });

  it.each([
    ["a random key", "7d9f2c1a-1111-4222-8333-444455556666"],
    ["someone else's email", "bruno@example.com"],
    ["someone else's CPF", "987.654.321-00"],
    ["someone else's phone", "+55 21 91234-5678"],
  ])("refuses to refund a boleto sale to %s", async (_label, key) => {
    const { calls } = mockFetch(kiwifyRoutes({ sales: [sale({ payment_method: "boleto" })] }));
    const res = await server.call("kiwify_refund_sale", { order: "9dAQA5a", pix_key: key }, AS_ANA);
    expect(res.error).toMatchObject({ code: "PRECONDITION", details: { reason: "PIX_KEY_NOT_BUYERS" } });
    expect(res.error.message).toContain("hand off");
    expect(refundCalls(calls)).toHaveLength(0);
  });

  it("does not refund on a matching CPF alone", async () => {
    const { calls } = mockFetch(kiwifyRoutes());
    const res = await server.call("kiwify_refund_sale", { order: "9dAQA5a", cpf: "12345678909" });
    expect(res.error.details.reason).toBe("IDENTITY_REQUIRED");
    expect(refundCalls(calls)).toHaveLength(0);
  });

  it.each([
    ["refunded", "ALREADY_REFUNDED"],
    ["pending_refund", "REFUND_IN_PROGRESS"],
    ["chargedback", "CHARGEBACK"],
    ["waiting_payment", "NOT_PAID"],
  ])("refuses a %s sale without calling refund", async (status, reason) => {
    const { calls } = mockFetch(kiwifyRoutes({ sales: [sale({ status })] }));
    const res = await server.call("kiwify_refund_sale", { order: "9dAQA5a" }, AS_ANA);
    expect(res.error).toMatchObject({ code: "PRECONDITION", details: { reason } });
    expect(refundCalls(calls)).toHaveLength(0);
  });

  it("refunds nothing for another buyer's sale", async () => {
    const { calls } = mockFetch(kiwifyRoutes({ sales: [sale({ customer: BRUNO })] }));
    const res = await server.call("kiwify_refund_sale", { order: "9dAQA5a" }, AS_ANA);
    expect(res.error.code).toBe("PRECONDITION");
    expect(refundCalls(calls)).toHaveLength(0);
  });

  it("refunds for an anonymous buyer only after their email matches", async () => {
    const { calls } = mockFetch(kiwifyRoutes());
    const res = await server.call("kiwify_refund_sale", { order: "9dAQA5a", email: "x@example.com" });
    expect(res.error.details.reason).toBe("IDENTITY_MISMATCH");
    expect(refundCalls(calls)).toHaveLength(0);
  });

  it("does not replay a refund that failed with a 5xx (OUTCOME_UNKNOWN)", async () => {
    const { calls } = mockFetch(
      kiwifyRoutes({ refundReply: () => ({ status: 502, body: { message: "Bad gateway" } }) }),
    );
    const res = await server.call("kiwify_refund_sale", { order: "9dAQA5a" }, AS_ANA);
    expect(res.error.code).toBe("OUTCOME_UNKNOWN");
    expect(refundCalls(calls)).toHaveLength(1);
  });

  it("does not replay a refund after a network failure", async () => {
    const { calls } = mockFetch(kiwifyRoutes({ refundReply: () => new Error("socket hang up") }));
    const res = await server.call("kiwify_refund_sale", { order: "9dAQA5a" }, AS_ANA);
    expect(res.error.code).toBe("OUTCOME_UNKNOWN");
    expect(res.error.message).toContain("kiwify_get_sale");
    expect(refundCalls(calls)).toHaveLength(1);
  });

  it("relays Kiwify's refusal as PROVIDER_REFUSED", async () => {
    mockFetch(
      kiwifyRoutes({
        refundReply: () => ({ status: 400, body: { error: "validation_error", message: "Refund period expired" } }),
      }),
    );
    const res = await server.call("kiwify_refund_sale", { order: "9dAQA5a" }, AS_ANA);
    expect(res.error.code).toBe("PROVIDER_REFUSED");
    expect(res.error.message).toContain("Refund period expired");
  });

  it("treats refunded:false as a refusal", async () => {
    mockFetch(kiwifyRoutes({ refundReply: () => ({ refunded: false }) }));
    const res = await server.call("kiwify_refund_sale", { order: "9dAQA5a" }, AS_ANA);
    expect(res.error.code).toBe("PROVIDER_REFUSED");
  });

  it("names the missing permission when the key cannot refund", async () => {
    mockFetch(kiwifyRoutes({ refundReply: () => ({ status: 403, body: { message: "forbidden" } }) }));
    const res = await server.call("kiwify_refund_sale", { order: "9dAQA5a" }, AS_ANA);
    expect(res.error.code).toBe("SCOPE_MISSING");
    expect(res.error.message).toContain("sales_refund");
  });
});
