/**
 * appmax_get_order, appmax_refund_order and appmax_refund_status against a
 * mocked API: identity rules first, then the happy paths and error mapping.
 */
import { createRequire } from "node:module";
import { describe, it, expect, beforeEach, afterEach } from "vitest";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch } = require("./harness");
const { registerOrderTools, resetRecentRefunds } = require("../tools/orders");
const client = require("../lib/client");
const { verified, staff, anonymous, tokenRoute, cardOrder, pixOrder } = require("./fixtures");

let server;
let savedEnv;

beforeEach(() => {
  savedEnv = { ...process.env };
  process.env.APPMAX_CLIENT_ID = "cid";
  process.env.APPMAX_CLIENT_SECRET = "csecret";
  delete process.env.APPMAX_ENVIRONMENT;
  client.settings.retryDelayMs = 0;
  client.resetToken();
  resetRecentRefunds();
  server = createFakeServer();
  registerOrderTools(server);
});

afterEach(() => {
  process.env = savedEnv;
});

function orderRoutes(order, extra = []) {
  return mockFetch([
    tokenRoute,
    { path: /^\/v1\/orders\/\d+$/, reply: () => ({ data: order }) },
    ...extra,
  ]);
}

describe("appmax_get_order", () => {
  it("opens the order when the given email matches, without document, metadata or ids of the customer", async () => {
    const { calls } = orderRoutes(cardOrder());
    const res = await server.call(
      "appmax_get_order",
      { order_id: "#3531", email: " ANA@example.com " },
      anonymous,
    );
    expect(res.isError).toBe(false);
    expect(res.data).toMatchObject({
      orderId: 3531,
      status: "aprovado",
      statusMeaning: "Payment approved.",
      currency: "BRL",
      totalPaid: 89.16,
      subtotal: 46.62,
      shipping: 27.38,
      installmentFee: 15.16,
      payment: {
        method: "card",
        installments: 12,
        installmentAmount: 7.43,
        cardBrand: "visa",
        cardLast4: "0010",
      },
      refundedAt: null,
    });
    expect(res.text).not.toContain("19100000000");
    expect(res.text).not.toContain("vip-should-never-appear");
    expect(res.text).not.toContain("2023");
    const api = calls.find((c) => c.path === "/v1/orders/3531");
    expect(api.url.host).toBe("api.appmax.com.br");
    expect(api.init.headers.Authorization).toBe("Bearer tok_1");
    const token = calls.find((c) => c.path === "/oauth2/token");
    expect(token.init.body).toContain("grant_type=client_credentials");
    expect(token.init.body).toContain("client_id=cid");
  });

  it("shows the Pix dates of a Pix order, never its payment reference", async () => {
    orderRoutes(pixOrder());
    const res = await server.call("appmax_get_order", { order_id: 3531 }, verified("ana@example.com"));
    expect(res.data.payment).toMatchObject({
      method: "pix",
      pixExpiresAt: "2026-11-11 09:53:29",
    });
    expect(res.text).not.toContain("E09089356202210251208APIcdbe38b4");
    expect(res.text).not.toContain("pay_reference");
  });

  it("lets the verified customer of record and staff open it without an email", async () => {
    orderRoutes(cardOrder());
    expect((await server.call("appmax_get_order", { order_id: 3531 }, verified("ana@example.com"))).isError).toBe(false);
    expect((await server.call("appmax_get_order", { order_id: 3531 }, staff)).isError).toBe(false);
  });

  it("asks for the checkout email before calling Appmax when nobody is verified", async () => {
    const { calls } = orderRoutes(cardOrder());
    const res = await server.call("appmax_get_order", { order_id: 3531 }, anonymous);
    expect(res.error).toMatchObject({ code: "PRECONDITION", details: { reason: "IDENTITY_REQUIRED" } });
    expect(calls).toHaveLength(0);
  });

  it("shares nothing when the email does not match (a CPF is not accepted as identity)", async () => {
    orderRoutes(cardOrder());
    const res = await server.call(
      "appmax_get_order",
      { order_id: 3531, email: "19100000000" },
      anonymous,
    );
    expect(res.error).toMatchObject({ code: "PRECONDITION", details: { reason: "IDENTITY_MISMATCH" } });
    expect(res.text).not.toContain("Ana");
    expect(res.text).not.toContain("ana@example.com");
  });

  it("does not open another customer's order for a verified customer", async () => {
    orderRoutes(cardOrder());
    const res = await server.call("appmax_get_order", { order_id: 3531 }, verified("bruno@example.com"));
    expect(res.error.code).toBe("PRECONDITION");
  });

  it("rejects something that is not an order number", async () => {
    mockFetch([tokenRoute]);
    const res = await server.call("appmax_get_order", { order_id: "abc", email: "a@b.c" }, anonymous);
    expect(res.error.code).toBe("BAD_INPUT");
  });

  it("maps 404 to NOT_FOUND", async () => {
    mockFetch([
      tokenRoute,
      { path: "/v1/orders/9", reply: () => ({ status: 404, body: { error: { message: "Order not found" } } }) },
    ]);
    const res = await server.call("appmax_get_order", { order_id: 9, email: "ana@example.com" }, anonymous);
    expect(res.error.code).toBe("NOT_FOUND");
  });

  it("maps rejected credentials to AUTH_FAILED", async () => {
    mockFetch([
      { method: "POST", path: "/oauth2/token", reply: () => ({ status: 401, body: { error: "invalid_client" } }) },
    ]);
    const res = await server.call("appmax_get_order", { order_id: 3531, email: "ana@example.com" }, anonymous);
    expect(res.error.code).toBe("AUTH_FAILED");
    expect(res.text).not.toContain("csecret");
  });

  it("retries a 429 and reports RATE_LIMITED when it persists", async () => {
    let hits = 0;
    mockFetch([
      tokenRoute,
      {
        path: "/v1/orders/3531",
        reply: () => {
          hits += 1;
          return { status: 429, body: { message: "Too Many Requests" } };
        },
      },
    ]);
    const res = await server.call("appmax_get_order", { order_id: 3531, email: "ana@example.com" }, anonymous);
    expect(res.error).toMatchObject({ code: "RATE_LIMITED", retryable: true });
    expect(hits).toBe(3);
  });

  it("retries a 5xx read, then answers PROVIDER_DOWN", async () => {
    mockFetch([
      tokenRoute,
      { path: "/v1/orders/3531", reply: () => ({ status: 503, body: {} }) },
    ]);
    const res = await server.call("appmax_get_order", { order_id: 3531, email: "ana@example.com" }, anonymous);
    expect(res.error.code).toBe("PROVIDER_DOWN");
  });

  it("uses the sandbox hosts when configured", async () => {
    process.env.APPMAX_ENVIRONMENT = "sandbox";
    const { calls } = orderRoutes(cardOrder());
    await server.call("appmax_get_order", { order_id: 3531 }, staff);
    expect(calls.map((c) => c.url.host)).toEqual([
      "auth.sandboxappmax.com.br",
      "api.sandboxappmax.com.br",
    ]);
  });
});

describe("appmax_refund_order", () => {
  const refundReply = (body) => ({
    status: 201,
    body: {
      data: {
        message: "Refund request accepted",
        refund: {
          id: 845,
          order_id: body.order_id,
          type: body.type,
          amount: body.value ?? 8916,
          status: "pending",
          created_at: "2026-12-07 10:00:00",
        },
      },
    },
  });

  function refundRoutes(order) {
    return orderRoutes(order, [
      { method: "POST", path: "/v1/orders/refund-request", reply: ({ body }) => refundReply(body) },
    ]);
  }

  it("refunds the whole order for the verified customer of record", async () => {
    const { calls } = refundRoutes(cardOrder());
    const res = await server.call("appmax_refund_order", { order_id: 3531 }, verified("ana@example.com"));
    expect(res.isError).toBe(false);
    expect(calls.find((c) => c.method === "POST" && c.path === "/v1/orders/refund-request").body).toEqual({
      order_id: 3531,
      type: "total",
    });
    expect(res.data.refund).toMatchObject({ refundId: 845, type: "full", amount: 89.16, status: "pending" });
    expect(res.data.note).toContain("being processed");
  });

  it("sends a partial refund in centavos", async () => {
    const { calls } = refundRoutes(pixOrder());
    const res = await server.call("appmax_refund_order", { order_id: 3531, amount: 20.5 }, staff);
    expect(res.isError).toBe(false);
    expect(calls.find((c) => c.path === "/v1/orders/refund-request").body).toEqual({
      order_id: 3531,
      type: "partial",
      value: 2050,
    });
    expect(res.data.refund).toMatchObject({ type: "partial", amount: 20.5 });
  });

  it("refuses an unverified caller even with the right email, before calling Appmax", async () => {
    const { calls } = refundRoutes(cardOrder());
    const res = await server.call("appmax_refund_order", { order_id: 3531 }, anonymous);
    expect(res.error.code).toBe("PRECONDITION");
    expect(calls).toHaveLength(0);
  });

  it("refuses a verified customer who is not the customer of record", async () => {
    const { calls } = refundRoutes(cardOrder());
    const res = await server.call("appmax_refund_order", { order_id: 3531 }, verified("bruno@example.com"));
    expect(res.error.code).toBe("PRECONDITION");
    expect(calls.some((c) => c.method === "POST" && c.path === "/v1/orders/refund-request")).toBe(false);
  });

  it.each([
    ["boleto", cardOrder({ payment: { method: "boleto", card: undefined, installments: undefined } }), "BOLETO_PANEL_ONLY"],
    ["refunded", cardOrder({ order: { status: "estornado" }, refund: { refunded_at: "2026-11-20 10:00:00" } }), "ALREADY_REFUNDED"],
    ["in review", cardOrder({ order: { status: "pendente_integracao_em_analise" } }), "REFUND_IN_REVIEW"],
    ["chargeback", cardOrder({ order: { status: "chargeback_em_disputa" } }), "DISPUTE_OPEN"],
    ["unpaid", cardOrder({ order: { status: "pendente", total_paid: 0 } }), "NOT_PAID"],
  ])("refuses a %s order without calling the refund endpoint", async (_label, order, reason) => {
    const { calls } = refundRoutes(order);
    const res = await server.call("appmax_refund_order", { order_id: 3531 }, staff);
    expect(res.error).toMatchObject({ code: "PRECONDITION", details: { reason } });
    expect(calls.some((c) => c.method === "POST" && c.path === "/v1/orders/refund-request")).toBe(false);
  });

  it("never refunds more than was paid", async () => {
    refundRoutes(cardOrder());
    const res = await server.call("appmax_refund_order", { order_id: 3531, amount: 100 }, staff);
    expect(res.error).toMatchObject({ code: "PRECONDITION", details: { reason: "OVER_REFUND" } });
  });

  it("refuses a second refund on the same order", async () => {
    refundRoutes(cardOrder());
    expect((await server.call("appmax_refund_order", { order_id: 3531, amount: 10 }, staff)).isError).toBe(false);
    const again = await server.call("appmax_refund_order", { order_id: 3531, amount: 10 }, staff);
    expect(again.error).toMatchObject({
      code: "PRECONDITION",
      details: { reason: "RECENT_REFUND_REQUEST", refundId: 845 },
    });
  });

  it("does not replay a refund on a 5xx: OUTCOME_UNKNOWN, and a retry is refused", async () => {
    let posts = 0;
    orderRoutes(cardOrder(), [
      {
        method: "POST",
        path: "/v1/orders/refund-request",
        reply: () => {
          posts += 1;
          return { status: 500, body: { error: { message: "boom" } } };
        },
      },
    ]);
    const res = await server.call("appmax_refund_order", { order_id: 3531 }, staff);
    expect(res.error.code).toBe("OUTCOME_UNKNOWN");
    expect(posts).toBe(1);
    const again = await server.call("appmax_refund_order", { order_id: 3531 }, staff);
    expect(again.error.details.reason).toBe("RECENT_REFUND_REQUEST");
    expect(posts).toBe(1);
  });

  it("maps a 400 business refusal from Appmax", async () => {
    orderRoutes(cardOrder(), [
      {
        method: "POST",
        path: "/v1/orders/refund-request",
        reply: () => ({ status: 400, body: { error: { message: "Order cannot be refunded" } } }),
      },
    ]);
    const res = await server.call("appmax_refund_order", { order_id: 3531 }, staff);
    expect(res.error.code).toBe("BAD_INPUT");
    expect(res.error.message).toContain("Order cannot be refunded");
  });

  it("fetches a new token once when Appmax answers 401", async () => {
    let tokens = 0;
    let orderHits = 0;
    mockFetch([
      {
        method: "POST",
        path: "/oauth2/token",
        reply: () => {
          tokens += 1;
          return { access_token: `tok_${tokens}`, expires_in: 3600 };
        },
      },
      {
        path: "/v1/orders/3531",
        reply: ({ init }) => {
          orderHits += 1;
          return init.headers.Authorization === "Bearer tok_1"
            ? { status: 401, body: { error: { message: "expired" } } }
            : { data: cardOrder() };
        },
      },
    ]);
    const res = await server.call("appmax_get_order", { order_id: 3531 }, staff);
    expect(res.isError).toBe(false);
    expect(tokens).toBe(2);
    expect(orderHits).toBe(2);
  });
});

describe("appmax_refund_status", () => {
  function statusRoutes(order, refund) {
    return orderRoutes(order, [
      {
        path: /^\/v1\/refunds\/\d+$/,
        reply: ({ path }) =>
          path.endsWith("/845")
            ? { data: { refund } }
            : { status: 404, body: { error: { message: "Refund not found" } } },
      },
    ]);
  }
  const refund = {
    id: 845,
    order_id: 3531,
    type: "partial",
    amount: 5000,
    status: "approved",
    metadata: { secret: "never" },
    created_at: "2026-12-03 14:10:00",
  };

  it("reports the refund to the customer of record", async () => {
    statusRoutes(cardOrder({ order: { status: "estornado" }, refund: { refunded_at: "2026-12-03 15:00:00" } }), refund);
    const res = await server.call("appmax_refund_status", { refund_id: 845, email: "ana@example.com" }, anonymous);
    expect(res.data).toMatchObject({
      refundId: 845,
      orderId: 3531,
      type: "partial",
      amount: 50,
      status: "approved",
      orderStatus: "estornado",
      refundedAt: "2026-12-03 15:00:00",
    });
    expect(res.data.note).toContain("card issuer");
    expect(res.text).not.toContain("never");
  });

  it("shares nothing with a non-matching email", async () => {
    statusRoutes(cardOrder(), refund);
    const res = await server.call("appmax_refund_status", { refund_id: 845, email: "x@example.com" }, anonymous);
    expect(res.error.details.reason).toBe("IDENTITY_MISMATCH");
    expect(res.text).not.toContain("5000");
  });

  it("maps an unknown refund to NOT_FOUND", async () => {
    statusRoutes(cardOrder(), refund);
    const res = await server.call("appmax_refund_status", { refund_id: 1 }, staff);
    expect(res.error.code).toBe("NOT_FOUND");
  });
});
