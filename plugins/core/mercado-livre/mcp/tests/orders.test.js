/**
 * Sales and shipment tools against a mocked Mercado Livre API.
 */
import { createRequire } from "node:module";
import { describe, it, expect, beforeEach, afterEach } from "vitest";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch, STAFF, ANON } = require("./harness");
const F = require("./fixtures");
const { registerOrderTools } = require("../tools/orders");
const { resetAccountCache } = require("../lib/account");

let server;
const realFetch = global.fetch;

beforeEach(() => {
  process.env.MERCADOLIVRE_ACCESS_TOKEN = "APP_USR-test";
  resetAccountCache();
  server = createFakeServer();
  registerOrderTools(server);
});

afterEach(() => {
  global.fetch = realFetch;
  delete process.env.MERCADOLIVRE_ACCESS_TOKEN;
});

const shipmentRoutes = (overrides) => [
  { path: `/shipments/${F.SHIPMENT_ID}`, reply: () => F.shipment(overrides) },
  {
    path: `/shipments/${F.SHIPMENT_ID}/carrier`,
    reply: () => ({ name: "Correios", url: "https://rastreamento.correios.com.br/x" }),
  },
  { path: `/shipments/${F.SHIPMENT_ID}/delays`, reply: () => ({ status: 404, body: { message: "Delays Not Found" } }) },
  {
    path: `/shipments/${F.SHIPMENT_ID}/history`,
    reply: () => [
      { status: "shipped", substatus: null, date: "2026-11-10T10:00:00.000Z" },
      { status: "handling", substatus: null, date: "2026-11-09T10:00:00.000Z" },
    ],
  },
];

const noClaims = { path: "/post-purchase/v1/claims/search", reply: () => ({ paging: { total: 0 }, data: [] }) };

describe("mercadolivre_get_order", () => {
  it("opens a sale when the buyer's nickname matches, with shipment and claims", async () => {
    const { calls } = mockFetch([...F.saleRoutes(), ...shipmentRoutes(), noClaims]);
    const res = await server.call(
      "mercadolivre_get_order",
      { order_id: `#${F.ORDER_ID}`, buyer_nickname: " @ana_souza " },
      ANON,
    );
    expect(res.isError).toBe(false);
    expect(res.data.saleNumber).toBe(F.ORDER_ID);
    expect(res.data.orders[0].items[0]).toMatchObject({ title: "Camiseta Basica", unitPrice: "50 BRL" });
    expect(res.data.orders[0].payments[0]).toMatchObject({ status: "approved", method: "pix" });
    expect(res.data.shipment).toMatchObject({ status: "shipped", trackingNumber: "BR123456789" });
    expect(res.data.supportSummary).toMatchObject({ isPaid: true, isCancelled: false, openClaims: 0 });
    expect(calls.every((c) => c.init.headers.Authorization === "Bearer APP_USR-test")).toBe(true);
    const claimSearch = calls.find((c) => c.path === "/post-purchase/v1/claims/search");
    expect(claimSearch.query.get("order_id")).toBe(F.ORDER_ID);
  });

  it("asks for the nickname before opening anything for a customer", async () => {
    mockFetch([...F.saleRoutes()]);
    const res = await server.call("mercadolivre_get_order", { order_id: F.ORDER_ID }, ANON);
    expect(res.error).toMatchObject({ code: "PRECONDITION", details: { reason: "IDENTITY_REQUIRED" } });
  });

  it("refuses a nickname that does not match, without leaking the sale", async () => {
    mockFetch([...F.saleRoutes()]);
    const res = await server.call(
      "mercadolivre_get_order",
      { order_id: F.ORDER_ID, buyer_nickname: "someone_else" },
      ANON,
    );
    expect(res.error).toMatchObject({ code: "PRECONDITION", details: { reason: "IDENTITY_MISMATCH" } });
    expect(res.text).not.toContain("Camiseta");
    expect(res.text).not.toContain("ANA_SOUZA");
  });

  it("lets the seller's team open a sale without a nickname", async () => {
    mockFetch([...F.saleRoutes(), ...shipmentRoutes(), noClaims]);
    const res = await server.call("mercadolivre_get_order", { order_id: F.ORDER_ID }, STAFF);
    expect(res.isError).toBe(false);
    expect(res.data.buyerNickname).toBe("ANA_SOUZA");
  });

  it("falls back to a pack (cart) id and reads all its orders", async () => {
    const second = "2000003508897200";
    mockFetch([
      { path: "/users/me", reply: () => F.me },
      { path: `/orders/${F.PACK_ID}`, reply: () => ({ status: 404, body: { message: "order_not_found" } }) },
      {
        path: `/packs/${F.PACK_ID}`,
        reply: () => ({
          id: Number(F.PACK_ID),
          shipment: { id: Number(F.SHIPMENT_ID) },
          orders: [{ id: Number(F.ORDER_ID) }, { id: Number(second) }],
          buyer: { id: F.BUYER_ID },
        }),
      },
      { path: `/orders/${F.ORDER_ID}`, reply: () => F.order({ pack_id: Number(F.PACK_ID) }) },
      { path: `/orders/${second}`, reply: () => F.order({ id: Number(second), pack_id: Number(F.PACK_ID) }) },
      ...shipmentRoutes(),
      noClaims,
    ]);
    const res = await server.call("mercadolivre_get_order", { order_id: F.PACK_ID }, STAFF);
    expect(res.isError).toBe(false);
    expect(res.data.packId).toBe(F.PACK_ID);
    expect(res.data.orders.map((o) => o.id)).toEqual([F.ORDER_ID, second]);
  });

  it("says plainly when the number is not a sale of this account", async () => {
    mockFetch([
      { path: "/users/me", reply: () => F.me },
      { path: /^\/orders\//, reply: () => ({ status: 404, body: { message: "order_not_found" } }) },
      { path: /^\/packs\//, reply: () => ({ status: 404, body: { message: "not found" } }) },
    ]);
    const res = await server.call("mercadolivre_get_order", { order_id: "2000000000000001" }, STAFF);
    expect(res.error.code).toBe("NOT_FOUND");
    expect(res.error.message).toContain("Minhas compras");
  });

  it("routes an Amazon order number to Amazon instead of searching", async () => {
    const { calls } = mockFetch([]);
    const res = await server.call("mercadolivre_get_order", { order_id: "701-1234567-1234567" }, STAFF);
    expect(res.error).toMatchObject({ code: "NOT_FOUND", details: { marketplace: "amazon" } });
    expect(calls).toHaveLength(0);
  });

  it("rejects text that is not a sale number", async () => {
    mockFetch([]);
    const res = await server.call("mercadolivre_get_order", { order_id: "my blue shirt" }, STAFF);
    expect(res.error.code).toBe("BAD_INPUT");
  });

  it("maps an expired token to AUTH_FAILED with a reconnect hint", async () => {
    mockFetch([{ path: `/orders/${F.ORDER_ID}`, reply: () => ({ status: 401, body: { message: "invalid_token" } }) }]);
    const res = await server.call("mercadolivre_get_order", { order_id: F.ORDER_ID }, STAFF);
    expect(res.error.code).toBe("AUTH_FAILED");
    expect(res.error.message).toMatch(/reconnect/i);
  });

  it("retries a 429 and then succeeds", async () => {
    let hits = 0;
    mockFetch([
      ...F.saleRoutes().filter((r) => r.path !== `/orders/${F.ORDER_ID}`),
      {
        path: `/orders/${F.ORDER_ID}`,
        reply: () => {
          hits += 1;
          return hits === 1
            ? { status: 429, body: { message: "local_rate_limited" }, headers: { "Retry-After": "0.001" } }
            : F.order();
        },
      },
      ...shipmentRoutes(),
      noClaims,
    ]);
    const res = await server.call("mercadolivre_get_order", { order_id: F.ORDER_ID }, STAFF);
    expect(res.isError).toBe(false);
    expect(hits).toBe(2);
  });

  it("reports RATE_LIMITED when the API keeps throttling", async () => {
    mockFetch([
      {
        path: `/orders/${F.ORDER_ID}`,
        reply: () => ({ status: 429, body: { message: "too_many_requests" }, headers: { "Retry-After": "0.001" } }),
      },
    ]);
    const res = await server.call("mercadolivre_get_order", { order_id: F.ORDER_ID }, STAFF);
    expect(res.error).toMatchObject({ code: "RATE_LIMITED", retryable: true });
  });
});

describe("mercadolivre_track_shipment", () => {
  it("returns status, carrier link, dates and history, never the address", async () => {
    const { calls } = mockFetch([...F.saleRoutes(), ...shipmentRoutes()]);
    const res = await server.call(
      "mercadolivre_track_shipment",
      { order_id: F.ORDER_ID, buyer_nickname: "ANA_SOUZA" },
      ANON,
    );
    expect(res.isError).toBe(false);
    expect(res.data.shipment).toMatchObject({
      status: "shipped",
      trackingNumber: "BR123456789",
      carrier: { name: "Correios", trackingUrl: "https://rastreamento.correios.com.br/x" },
      deliveryLimit: "2026-11-30T00:00:00.000-03:00",
      destination: { city: "Campinas", state: "São Paulo" },
    });
    expect(res.data.shipment.history.map((h) => h.status)).toEqual(["handling", "shipped"]);
    expect(res.data.shipment.delays).toBeUndefined();
    expect(res.text).not.toContain("Rua das Flores");
    expect(res.text).not.toContain("11955448822");
    expect(res.text).not.toContain("Ana Souza");
    const get = calls.find((c) => c.path === `/shipments/${F.SHIPMENT_ID}`);
    expect(get.init.headers["x-format-new"]).toBe("true");
  });

  it("explains a sale with no Mercado Envios shipment", async () => {
    mockFetch([...F.saleRoutes({ orderOverrides: { shipping: { id: null } } })]);
    const res = await server.call("mercadolivre_track_shipment", { order_id: F.ORDER_ID }, STAFF);
    expect(res.error.code).toBe("PRECONDITION");
    expect(res.error.message).toMatch(/no Mercado Envios shipment/);
  });

  it("retries a failing GET and then reports PROVIDER_DOWN", async () => {
    let hits = 0;
    mockFetch([
      ...F.saleRoutes(),
      {
        path: /^\/shipments\//,
        reply: () => {
          hits += 1;
          return { status: 503, body: { message: "unavailable" } };
        },
      },
    ]);
    const res = await server.call("mercadolivre_track_shipment", { order_id: F.ORDER_ID }, STAFF);
    expect(res.error).toMatchObject({ code: "PROVIDER_DOWN", retryable: true });
    expect(hits).toBeGreaterThanOrEqual(3);
  }, 20000);
});

describe("mercadolivre_find_orders", () => {
  it("searches the seller's sales for the seller's team", async () => {
    const { calls } = mockFetch([
      { path: "/users/me", reply: () => F.me },
      {
        path: "/orders/search",
        reply: () => ({
          results: [F.order({ buyer: { id: F.BUYER_ID, nickname: "ANA_SOUZA" } })],
          paging: { total: 31, offset: 0, limit: 10 },
        }),
      },
    ]);
    const res = await server.call(
      "mercadolivre_find_orders",
      { query: "camiseta", status: "unpaid", from: "2026-11-01" },
      STAFF,
    );
    expect(res.isError).toBe(false);
    expect(res.data.total).toBe(31);
    expect(res.data.orders[0]).toMatchObject({ id: F.ORDER_ID, buyerNickname: "ANA_SOUZA" });
    const search = calls.find((c) => c.path === "/orders/search");
    expect(search.query.get("seller")).toBe(String(F.SELLER_ID));
    expect(search.query.get("q")).toBe("camiseta");
    expect(search.query.get("order.status")).toBe("confirmed,payment_required,payment_in_process,partially_paid");
    expect(search.query.get("order.date_created.from")).toBe("2026-11-01T00:00:00.000-00:00");
    expect(search.query.get("sort")).toBe("date_desc");
  });

  it("refuses customers without calling the API", async () => {
    const { calls } = mockFetch([]);
    const res = await server.call("mercadolivre_find_orders", { query: "ANA_SOUZA" }, ANON);
    expect(res.error.code).toBe("PRECONDITION");
    expect(calls).toHaveLength(0);
  });

  it("rejects a date it cannot read", async () => {
    mockFetch([{ path: "/users/me", reply: () => F.me }]);
    const res = await server.call("mercadolivre_find_orders", { from: "last tuesday" }, STAFF);
    expect(res.error.code).toBe("BAD_INPUT");
  });
});
