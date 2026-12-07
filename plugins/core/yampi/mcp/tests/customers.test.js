import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { BASE, makeCustomer, makeOrder } = require("./fixtures");
const { createFakeServer, mockFetch, verified, NOBODY } = require("./harness");
const { registerCustomerTools } = require("../tools/customers");
const toolRisk = require("../tool-risk");

let server;
beforeEach(() => {
  server = createFakeServer();
  registerCustomerTools(server);
});

const ana = makeCustomer();
const anaLookalike = makeCustomer({ id: 78, email: "ana@example.com.br", cpf: "11122233344" });

function routes({
  customers = [anaLookalike, ana],
  orders = [makeOrder()],
  searchOrders = [],
} = {}) {
  return [
    { method: "GET", path: `${BASE}/search/customers`, reply: () => ({ data: customers }) },
    {
      method: "GET",
      path: `${BASE}/orders`,
      reply: ({ query }) => ({
        data: query.get("customer_document") === "12345678909" ? orders : [],
        meta: { pagination: { total: orders.length, total_pages: 1 } },
      }),
    },
    { method: "GET", path: `${BASE}/search/orders`, reply: () => ({ data: searchOrders }) },
  ];
}

describe("yampi_find_customer", () => {
  it("finds by exact email (not a lookalike) with recent orders by CPF", async () => {
    const { calls } = mockFetch(routes());
    const { data } = await server.call("yampi_find_customer", { email: "ANA@example.com" });
    expect(data.found).toBe(true);
    expect(data.customer).toMatchObject({
      id: 77,
      email: "ana@example.com",
      document: "CPF ending 09",
    });
    expect(data.recentOrders[0]).toMatchObject({ number: 1042, paymentMethod: "pix" });
    expect(calls.find((c) => c.path === `${BASE}/orders`).query.get("customer_document")).toBe(
      "12345678909",
    );
    expect(JSON.stringify(data)).not.toMatch(/customer-secret-token|12345678909/);
  });

  it("finds by CPF typed with punctuation", async () => {
    mockFetch(routes());
    const { data } = await server.call("yampi_find_customer", { document: "123.456.789-09" });
    expect(data.customer.id).toBe(77);
  });

  it("rejects a malformed document", async () => {
    const { calls } = mockFetch(routes());
    const res = await server.call("yampi_find_customer", { document: "123" });
    expect(res.error.code).toBe("BAD_INPUT");
    expect(calls).toHaveLength(0);
  });

  it("returns found=false when nothing matches exactly", async () => {
    mockFetch(routes({ customers: [anaLookalike] }));
    const { data } = await server.call("yampi_find_customer", { email: "ana@example.com" });
    expect(data.found).toBe(false);
  });

  it("falls back to the order search filtered by exact email when the customer has no document", async () => {
    const noDoc = makeCustomer({ cpf: null });
    const other = makeOrder({
      id: 901,
      number: 2000,
      customer_id: 99,
      customer: { id: 99, email: "bia@example.com" },
    });
    mockFetch(routes({ customers: [noDoc], searchOrders: [makeOrder(), other] }));
    const { data } = await server.call("yampi_find_customer", { email: "ana@example.com" });
    expect(data.recentOrders.map((o) => o.number)).toEqual([1042]);
  });
});

describe("customer lookups are bound to the verified customer", () => {
  const LOOKUPS = [
    ["yampi_find_customer", { email: "ana@example.com" }],
    ["yampi_list_customer_orders", { email: "ana@example.com" }],
  ];

  it("declares them as customer data", () => {
    expect(toolRisk.customerData).toEqual(expect.arrayContaining(LOOKUPS.map(([name]) => name)));
  });

  it.each(LOOKUPS)("%s refuses when nobody is verified", async (name, args) => {
    const { calls } = mockFetch(routes());
    const res = await server.call(name, args, NOBODY);
    expect(res.text).toMatch(/not verified/);
    expect(calls).toHaveLength(0);
  });

  it.each(LOOKUPS)("%s refuses another person's email", async (name, args) => {
    const { calls } = mockFetch(routes());
    const res = await server.call(name, args, verified({ email: "bia@example.com" }));
    expect(res.text).toMatch(/not the verified customer/);
    expect(calls).toHaveLength(0);
  });

  it("answers the verified customer with their own records", async () => {
    mockFetch(routes());
    const { data } = await server.call(
      "yampi_list_customer_orders",
      {},
      verified({ email: "ana@example.com" }),
    );
    expect(data.items[0].number).toBe(1042);
  });

  it("never lists someone else's orders for their own email plus another CPF", async () => {
    const victimOrder = makeOrder({ id: 99, number: 5555, customer_id: 2 });
    const { calls } = mockFetch([
      { method: "GET", path: `${BASE}/search/customers`, reply: () => ({ data: [ana] }) },
      {
        method: "GET",
        path: `${BASE}/orders`,
        reply: ({ query }) => ({
          data: query.get("customer_document") === "22222222222" ? [victimOrder] : [makeOrder()],
          meta: { pagination: { total: 1, total_pages: 1 } },
        }),
      },
    ]);
    const res = await server.call(
      "yampi_list_customer_orders",
      { email: "ana@example.com", document: "22222222222" },
      verified({ email: "ana@example.com" }),
    );
    expect(res.error.code).toBe("PRECONDITION");
    expect(res.text).not.toMatch(/5555/);
    expect(calls.some((c) => c.query.get("customer_document") === "22222222222")).toBe(false);

    // Their own email alone lists by the account's own CPF.
    const own = await server.call(
      "yampi_list_customer_orders",
      { email: "ana@example.com" },
      verified({ email: "ana@example.com" }),
    );
    expect(own.data.items.map((o) => o.number)).toEqual([1042]);
    expect(calls.at(-1).query.get("customer_document")).toBe("12345678909");
  });

  it("refuses a CPF that belongs to someone else", async () => {
    mockFetch(routes());
    const res = await server.call(
      "yampi_find_customer",
      { document: "12345678909" },
      verified({ email: "bia@example.com" }),
    );
    expect(res.error.code).toBe("PRECONDITION");
    expect(res.text).not.toMatch(/Ana/);
  });
});

describe("yampi_list_customer_orders", () => {
  it("pages through orders by CPF, newest first", async () => {
    const older = makeOrder({ id: 800, number: 1000, created_at: { date: "2025-01-01 10:00:00" } });
    const { calls } = mockFetch(routes({ orders: [older, makeOrder()] }));
    const { data } = await server.call("yampi_list_customer_orders", {
      document: "12345678909",
      limit: 2,
      page: 1,
    });
    expect(data.items.map((o) => o.number)).toEqual([1042, 1000]);
    expect(data.total).toBe(2);
    const req = calls.find((c) => c.path === `${BASE}/orders`);
    expect(req.query.get("limit")).toBe("2");
  });

  it("surfaces Yampi being down as PROVIDER_DOWN", async () => {
    mockFetch([
      { method: "GET", path: `${BASE}/search/customers`, reply: () => ({ status: 503, body: {} }) },
    ]);
    const res = await server.call("yampi_list_customer_orders", { email: "ana@example.com" });
    expect(res.error).toMatchObject({ code: "PROVIDER_DOWN", retryable: true });
  });
});
