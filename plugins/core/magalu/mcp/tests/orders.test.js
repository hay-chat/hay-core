/**
 * Order and delivery tools against a mocked Magalu API.
 */
import { createRequire } from "node:module";
import { describe, it, expect, beforeEach, afterEach } from "vitest";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch, STAFF, ANON } = require("./harness");
const F = require("./fixtures");
const { registerOrderTools } = require("../tools/orders");

const VERIFIED = (email, phone) => ({
  _meta: { "chat.hay/customer": { trust: "verified", source: "webchat", email, phone } },
});

let server;
const realFetch = global.fetch;

beforeEach(() => {
  process.env.MAGALU_ACCESS_TOKEN = "magalu-test-token";
  server = createFakeServer();
  registerOrderTools(server);
});

afterEach(() => {
  global.fetch = realFetch;
  delete process.env.MAGALU_ACCESS_TOKEN;
});

const PII = ["99999999999", "Rua das Flores", "1990-01-01", "01000000"];

describe("magalu_get_order", () => {
  it("opens the order for a customer who gives the email on it, without personal data", async () => {
    const { calls } = mockFetch(F.orderRoutes());
    const res = await server.call(
      "magalu_get_order",
      { order_code: `#LU-${F.ORDER_CODE}`, email: " ANA.Souza@example.com " },
      ANON,
    );
    expect(res.isError).toBe(false);
    expect(res.data.order).toMatchObject({
      code: F.ORDER_CODE,
      status: "approved",
      total: "139.9 BRL",
      freight: "10 BRL",
      payments: [{ method: "Pix", amount: "139.9 BRL" }],
    });
    expect(res.data.order.deliveries[0]).toMatchObject({
      status: "shipped",
      carrier: "Magalu Entregas",
      trackingUrl: "https://rastreio.example.com/abc",
      deliverBy: "2099-12-20",
      items: [{ name: "Cafeteira Elétrica", quantity: 1, unitPrice: "129.9 BRL" }],
    });
    expect(res.data.order.discount).toBeUndefined();
    expect(res.data.tickets[0]).toMatchObject({ protocol: F.PROTOCOL, waitingFor: "seller" });
    expect(res.data.supportSummary).toMatchObject({
      isPaid: true,
      isCancelled: false,
      allDelivered: false,
      pastDeliveryDeadline: false,
      openTickets: 1,
    });
    for (const secret of PII) expect(res.text).not.toContain(secret);
    expect(calls[0].path).toBe(`/seller/v1/orders/${F.ORDER_CODE}`);
    expect(calls[1].query.get("order__code")).toBe(F.ORDER_CODE);
    expect(calls.every((c) => c.init.headers.Authorization === "Bearer magalu-test-token")).toBe(true);
  });

  it("matches the phone on the order however it is formatted", async () => {
    mockFetch(F.orderRoutes());
    const res = await server.call(
      "magalu_get_order",
      { order_code: F.ORDER_CODE, phone: "+55 (11) 98765-4321" },
      ANON,
    );
    expect(res.isError).toBe(false);
  });

  it("opens the order for the customer core verified, without asking again", async () => {
    mockFetch(F.orderRoutes());
    const res = await server.call("magalu_get_order", { order_code: F.ORDER_CODE }, VERIFIED(F.EMAIL));
    expect(res.isError).toBe(false);
  });

  it("asks for the email or phone before opening anything for a customer", async () => {
    const { calls } = mockFetch(F.orderRoutes());
    const res = await server.call("magalu_get_order", { order_code: F.ORDER_CODE }, ANON);
    expect(res.error).toMatchObject({ code: "PRECONDITION", details: { reason: "IDENTITY_REQUIRED" } });
    expect(calls.map((c) => c.path)).toEqual([`/seller/v1/orders/${F.ORDER_CODE}`]);
  });

  it("refuses an email that does not match, without leaking the order", async () => {
    mockFetch(F.orderRoutes());
    const res = await server.call(
      "magalu_get_order",
      { order_code: F.ORDER_CODE, email: "someone@example.com" },
      ANON,
    );
    expect(res.error).toMatchObject({ code: "PRECONDITION", details: { reason: "IDENTITY_MISMATCH" } });
    expect(res.text).not.toContain("Cafeteira");
    expect(res.text).not.toContain("Ana");
    expect(res.text).not.toContain(F.EMAIL);
  });

  it("refuses a verified customer asking about someone else's order", async () => {
    mockFetch(F.orderRoutes());
    const res = await server.call(
      "magalu_get_order",
      { order_code: F.ORDER_CODE },
      VERIFIED("other@example.com"),
    );
    expect(res.error.code).toBe("PRECONDITION");
  });

  it("lets the seller's team open an order without identity", async () => {
    mockFetch(F.orderRoutes());
    const res = await server.call("magalu_get_order", { order_code: F.ORDER_CODE }, STAFF);
    expect(res.isError).toBe(false);
  });

  it("flags a delivery past its deadline", async () => {
    mockFetch(
      F.orderRoutes({
        orderOverrides: {
          deliveries: [F.delivery({ shipping: { ...F.delivery().shipping, deadline: { limit_date: "2026-01-01" } } })],
        },
        tickets: [],
      }),
    );
    const res = await server.call("magalu_get_order", { order_code: F.ORDER_CODE }, STAFF);
    expect(res.data.supportSummary).toMatchObject({ pastDeliveryDeadline: true, openTickets: 0 });
    expect(res.data.next).toContain("magalu_track_delivery");
  });

  it("still answers when the tickets cannot be read", async () => {
    mockFetch([
      { path: `/seller/v1/orders/${F.ORDER_CODE}`, reply: () => F.order() },
      { path: "/seller/v0/tickets", reply: () => ({ status: 403, body: { slug: "FORBIDDEN", message: "Forbidden" } }) },
    ]);
    const res = await server.call("magalu_get_order", { order_code: F.ORDER_CODE }, STAFF);
    expect(res.isError).toBe(false);
    expect(res.data.tickets).toBeUndefined();
    expect(res.data.supportSummary.openTickets).toBeUndefined();
  });

  it("says plainly when the order is not on this store", async () => {
    mockFetch([
      { path: /^\/seller\/v1\/orders\//, reply: () => ({ status: 404, body: { slug: "NOT_FOUND", message: "Not found" } }) },
    ]);
    const res = await server.call("magalu_get_order", { order_code: "999999" }, STAFF);
    expect(res.error.code).toBe("NOT_FOUND");
    expect(res.error.message).toContain("Meus pedidos");
  });

  it("routes a Mercado Livre sale number to Mercado Livre without calling Magalu", async () => {
    const { calls } = mockFetch([]);
    const res = await server.call("magalu_get_order", { order_code: "2000003508897196" }, STAFF);
    expect(res.error).toMatchObject({ code: "NOT_FOUND", details: { marketplace: "mercado_livre" } });
    expect(calls).toHaveLength(0);
  });

  it("rejects something that is not an order number", async () => {
    const { calls } = mockFetch([]);
    const res = await server.call("magalu_get_order", { order_code: "meu pedido" }, STAFF);
    expect(res.error.code).toBe("BAD_INPUT");
    expect(calls).toHaveLength(0);
  });

  it("maps an expired token to AUTH_FAILED", async () => {
    mockFetch([
      { path: /^\/seller\/v1\/orders\//, reply: () => ({ status: 401, body: { slug: "UNAUTHORIZED", message: "Unauthorized" } }) },
    ]);
    const res = await server.call("magalu_get_order", { order_code: F.ORDER_CODE }, STAFF);
    expect(res.error.code).toBe("AUTH_FAILED");
    expect(res.error.message).toContain("reconnect");
  });

  it("fails with AUTH_FAILED when no token was injected", async () => {
    delete process.env.MAGALU_ACCESS_TOKEN;
    const { calls } = mockFetch(F.orderRoutes());
    const res = await server.call("magalu_get_order", { order_code: F.ORDER_CODE }, STAFF);
    expect(res.error.code).toBe("AUTH_FAILED");
    expect(calls).toHaveLength(0);
  });

  it("retries a rate-limited read, then succeeds", async () => {
    let hits = 0;
    mockFetch([
      {
        path: `/seller/v1/orders/${F.ORDER_CODE}`,
        reply: () =>
          ++hits === 1
            ? { status: 429, body: { slug: "TOO_MANY_REQUESTS", message: "Too many" }, headers: { "Retry-After": "0" } }
            : F.order(),
      },
      { path: "/seller/v0/tickets", reply: () => ({ results: [] }) },
    ]);
    const res = await server.call("magalu_get_order", { order_code: F.ORDER_CODE }, STAFF);
    expect(res.isError).toBe(false);
    expect(hits).toBe(2);
  });

  it("gives up with RATE_LIMITED when Magalu keeps refusing", async () => {
    let hits = 0;
    mockFetch([
      {
        path: `/seller/v1/orders/${F.ORDER_CODE}`,
        reply: () => {
          hits += 1;
          return { status: 429, body: { slug: "TOO_MANY_REQUESTS", message: "Too many" } };
        },
      },
    ]);
    const res = await server.call("magalu_get_order", { order_code: F.ORDER_CODE }, STAFF);
    expect(res.error.code).toBe("RATE_LIMITED");
    expect(res.error.retryable).toBe(true);
    expect(hits).toBe(3);
  });

  it("reports PROVIDER_DOWN after retrying a failing read", async () => {
    let hits = 0;
    mockFetch([
      {
        path: `/seller/v1/orders/${F.ORDER_CODE}`,
        reply: () => {
          hits += 1;
          return { status: 503, body: { slug: "SERVICE_UNAVAILABLE", message: "Service unavailable" } };
        },
      },
    ]);
    const res = await server.call("magalu_get_order", { order_code: F.ORDER_CODE }, STAFF);
    expect(res.error.code).toBe("PROVIDER_DOWN");
    expect(hits).toBe(3);
  });
});

describe("magalu_track_delivery", () => {
  const trackRoutes = (deliveryOverrides = {}, history) => [
    ...F.orderRoutes(),
    { path: `/seller/v1/deliveries/${F.DELIVERY_ID}`, reply: () => F.delivery({ shipped_at: "2026-11-11T15:00:00Z", ...deliveryOverrides }) },
    {
      path: `/seller/v1/deliveries/${F.DELIVERY_ID}/histories`,
      reply: () => ({
        results: history ?? [
          { created_at: new Date().toISOString(), description: "Em trânsito" },
          { created_at: "2026-11-11T15:00:00Z", description: "Enviado" },
        ],
      }),
    },
  ];

  it("tracks each delivery with carrier, link, dates and updates, and no address", async () => {
    const { calls } = mockFetch(trackRoutes());
    const res = await server.call(
      "magalu_track_delivery",
      { order_code: F.ORDER_CODE, email: F.EMAIL },
      ANON,
    );
    expect(res.isError).toBe(false);
    expect(res.data.deliveries[0]).toMatchObject({
      status: "shipped",
      carrier: "Magalu Entregas",
      trackingUrl: "https://rastreio.example.com/abc",
      shippedAt: "2026-11-11T15:00:00Z",
      deliverBy: "2099-12-20",
      updates: [{ status: "Em trânsito" }, { status: "Enviado" }],
    });
    expect(res.data.deliveries[0].stale).toBeUndefined();
    expect(res.data.summary).toContain("shipped, on its way");
    for (const secret of PII) expect(res.text).not.toContain(secret);
    const historyCall = calls.find((c) => c.path.endsWith("/histories"));
    expect(historyCall.query.get("_sort")).toBe("created_at:desc");
  });

  it("flags a shipment with no update for days", async () => {
    mockFetch(trackRoutes({}, [{ created_at: "2026-11-11T15:00:00Z", description: "Enviado" }]));
    const res = await server.call("magalu_track_delivery", { order_code: F.ORDER_CODE }, STAFF);
    expect(res.data.deliveries[0].stale).toMatchObject({ reason: "NO_CARRIER_UPDATE" });
    expect(res.data.next).toContain("Meus pedidos");
  });

  it("does not flag a delivered package", async () => {
    mockFetch(trackRoutes({ status: "delivered", delivered_at: "2026-11-14T12:00:00Z" }));
    const res = await server.call("magalu_track_delivery", { order_code: F.ORDER_CODE }, STAFF);
    expect(res.data.deliveries[0]).toMatchObject({ statusText: "delivered", deliveredAt: "2026-11-14T12:00:00Z" });
    expect(res.data.deliveries[0].stale).toBeUndefined();
    expect(res.data.summary).toContain("on 2026-11-14");
  });

  it("never reads the deliveries for a caller who does not own the order", async () => {
    const { calls } = mockFetch(trackRoutes());
    const res = await server.call(
      "magalu_track_delivery",
      { order_code: F.ORDER_CODE, email: "x@example.com" },
      ANON,
    );
    expect(res.error.code).toBe("PRECONDITION");
    expect(calls.some((c) => c.path.startsWith("/seller/v1/deliveries"))).toBe(false);
  });

  it("says which delivery codes exist when the one asked is not on the order", async () => {
    mockFetch(trackRoutes());
    const res = await server.call(
      "magalu_track_delivery",
      { order_code: F.ORDER_CODE, delivery: "nope" },
      STAFF,
    );
    expect(res.error.code).toBe("NOT_FOUND");
  });

  it("explains an order with no delivery yet", async () => {
    mockFetch([
      { path: `/seller/v1/orders/${F.ORDER_CODE}`, reply: () => F.order({ status: "new", deliveries: [] }) },
    ]);
    const res = await server.call("magalu_track_delivery", { order_code: F.ORDER_CODE }, STAFF);
    expect(res.error.code).toBe("PRECONDITION");
    expect(res.error.message).toContain("payment is approved");
  });

  it("falls back to the delivery on the order when the delivery record is gone", async () => {
    mockFetch([
      ...F.orderRoutes(),
      { path: `/seller/v1/deliveries/${F.DELIVERY_ID}`, reply: () => ({ status: 404, body: { message: "Not found" } }) },
      { path: `/seller/v1/deliveries/${F.DELIVERY_ID}/histories`, reply: () => ({ status: 500, body: {} }) },
    ]);
    const res = await server.call("magalu_track_delivery", { order_code: F.ORDER_CODE }, STAFF);
    expect(res.isError).toBe(false);
    expect(res.data.deliveries[0]).toMatchObject({ status: "shipped", carrier: "Magalu Entregas" });
    expect(res.data.deliveries[0].updates).toBeUndefined();
  });
});

describe("magalu_find_orders", () => {
  it("searches for the seller's team with mapped filters", async () => {
    const { calls } = mockFetch([
      { path: "/seller/v1/orders", reply: () => ({ meta: { links: { next: "?_offset=10" } }, results: [F.order()] }) },
    ]);
    const res = await server.call(
      "magalu_find_orders",
      { status: "pago", from: "2026-11-01", to: "2026-11-30", limit: 5 },
      STAFF,
    );
    expect(res.isError).toBe(false);
    expect(res.data.orders[0]).toMatchObject({
      code: F.ORDER_CODE,
      status: "approved",
      total: "139.9 BRL",
      customerName: "Ana Souza",
      deliveries: [{ status: "shipped" }],
    });
    expect(res.data.summary).toContain("more exist");
    const q = calls[0].query;
    expect(q.get("status")).toBe("approved");
    expect(q.get("purchased_at__gte")).toBe("2026-11-01T00:00:00-03:00");
    expect(q.get("purchased_at__lte")).toBe("2026-11-30T23:59:59-03:00");
    expect(q.get("_sort")).toBe("purchased_at:desc");
    expect(q.get("_limit")).toBe("5");
  });

  it("is refused to anyone but the seller's team, before Magalu is called", async () => {
    const { calls } = mockFetch([]);
    const res = await server.call("magalu_find_orders", {}, VERIFIED(F.EMAIL));
    expect(res.error.code).toBe("PRECONDITION");
    expect(calls).toHaveLength(0);
  });

  it("rejects an unknown status word", async () => {
    const { calls } = mockFetch([]);
    const res = await server.call("magalu_find_orders", { status: "lost" }, STAFF);
    expect(res.error.code).toBe("BAD_INPUT");
    expect(calls).toHaveLength(0);
  });

  it("rejects a date it cannot read", async () => {
    mockFetch([]);
    const res = await server.call("magalu_find_orders", { from: "ontem à tarde" }, STAFF);
    expect(res.error.code).toBe("BAD_INPUT");
  });

  it("says when nothing matches", async () => {
    mockFetch([{ path: "/seller/v1/orders", reply: () => ({ results: [] }) }]);
    const res = await server.call("magalu_find_orders", { order_code: "LU-555555" }, STAFF);
    expect(res.data.orders).toEqual([]);
    expect(res.data.summary).toContain("No orders");
  });
});
