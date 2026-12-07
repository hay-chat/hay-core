import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { BASE, makeOrder } = require("./fixtures");
const { createFakeServer, mockFetch, verified, NOBODY } = require("./harness");
const { registerCustomerTools } = require("../tools/customers");

let server;
beforeEach(() => {
  server = createFakeServer();
  registerCustomerTools(server);
});

const ACCOUNT = {
  id: 7,
  first_name: "Ana",
  last_name: "Silva",
  email: "ana@example.com",
  phone: "+1 415 555 0101",
  notes: "Asked for a discount twice",
  date_created: "2024-01-01T10:00:00Z",
};

function routes({ accounts = [ACCOUNT], byEmail = [], byAccount = [] } = {}) {
  return [
    { method: "GET", path: `${BASE}/v3/customers`, reply: () => ({ data: accounts }) },
    {
      method: "GET",
      path: `${BASE}/v2/orders`,
      reply: ({ query }) =>
        query.get("customer_id") ? byAccount : query.get("email") ? byEmail : [],
    },
  ];
}

describe("bigcommerce_find_customer", () => {
  it("returns the verified customer's own account and recent orders, merged and newest first", async () => {
    const guest = makeOrder({ id: 90, date_created: "Mon, 01 Jan 2024 10:00:00 +0000" });
    const mine = makeOrder({ id: 100, customer_id: 7 });
    const { calls } = mockFetch(routes({ byEmail: [guest, mine], byAccount: [mine] }));
    const res = await server.call(
      "bigcommerce_find_customer",
      {},
      verified({ email: "ana@example.com" }),
    );
    expect(res.isError).toBe(false);
    expect(calls[0].query.get("email:in")).toBe("ana@example.com");
    expect(res.data.customer).toMatchObject({ customerId: 7, name: "Ana Silva" });
    expect(res.data.recentOrders.map((o) => o.orderNumber)).toEqual([100, 90]);
    expect(res.text).not.toMatch(/discount twice/);
    const orderCall = calls.find((c) => c.query.get("email"));
    expect(orderCall.query.get("sort")).toBe("date_created:desc");
  });

  it("drops orders the API returns that are not this customer's", async () => {
    const other = makeOrder({
      id: 101,
      billing_address: { ...makeOrder().billing_address, email: "eve@example.com" },
    });
    mockFetch(routes({ byEmail: [other] }));
    const res = await server.call(
      "bigcommerce_find_customer",
      {},
      verified({ email: "ana@example.com" }),
    );
    expect(res.data.recentOrders).toEqual([]);
  });

  it("lists guest orders when there is no account", async () => {
    mockFetch(routes({ accounts: [], byEmail: [makeOrder()] }));
    const res = await server.call("bigcommerce_find_customer", { email: "ana@example.com" });
    expect(res.data).toMatchObject({ found: true, hasAccount: false, customer: null });
    expect(res.data.recentOrders).toHaveLength(1);
  });

  it("answers found=false when nothing matches", async () => {
    mockFetch(routes({ accounts: [] }));
    const res = await server.call("bigcommerce_find_customer", { email: "nobody@example.com" });
    expect(res.data.found).toBe(false);
  });

  it("refuses a verified customer asking for someone else", async () => {
    const { calls } = mockFetch(routes());
    const res = await server.call(
      "bigcommerce_find_customer",
      { email: "eve@example.com" },
      verified({ email: "ana@example.com" }),
    );
    expect(res.error.code).toBe("PRECONDITION");
    expect(calls).toHaveLength(0);
  });

  it("refuses an unverified caller", async () => {
    const { calls } = mockFetch(routes());
    const res = await server.call(
      "bigcommerce_find_customer",
      { email: "ana@example.com" },
      NOBODY,
    );
    expect(res.error.code).toBe("PRECONDITION");
    expect(calls).toHaveLength(0);
  });

  it("finds by phone only on an exact phone match, and asks for the email when several match", async () => {
    mockFetch(routes({ accounts: [ACCOUNT, { ...ACCOUNT, id: 8, email: "b@example.com" }] }));
    const res = await server.call("bigcommerce_find_customer", { phone: "(415) 555-0101" });
    expect(res.error.code).toBe("BAD_INPUT");
    expect(res.text).not.toMatch(/b@example.com/);
  });

  it("maps auth failure to AUTH_FAILED", async () => {
    mockFetch([
      { method: "GET", path: `${BASE}/v3/customers`, reply: () => ({ status: 401, body: {} }) },
    ]);
    const res = await server.call("bigcommerce_find_customer", { email: "ana@example.com" });
    expect(res.error.code).toBe("AUTH_FAILED");
  });
});

describe("bigcommerce_list_customer_orders", () => {
  it("pages with limit and says when there may be more", async () => {
    const orders = [makeOrder({ id: 100 }), makeOrder({ id: 99 })];
    const { calls } = mockFetch(routes({ accounts: [], byEmail: orders }));
    const res = await server.call("bigcommerce_list_customer_orders", {
      email: "ana@example.com",
      limit: 2,
      page: 3,
    });
    expect(res.data.orders.map((o) => o.orderNumber)).toEqual([100, 99]);
    expect(res.data.more).toMatch(/page 4/);
    const call = calls.find((c) => c.query.get("email"));
    expect(call.query.get("limit")).toBe("2");
    expect(call.query.get("page")).toBe("3");
  });

  it("returns an empty list with a next step (204 from BigCommerce)", async () => {
    mockFetch([
      { method: "GET", path: `${BASE}/v3/customers`, reply: () => ({ data: [] }) },
      { method: "GET", path: `${BASE}/v2/orders`, reply: () => ({ status: 204, body: null }) },
    ]);
    const res = await server.call("bigcommerce_list_customer_orders", { email: "ana@example.com" });
    expect(res.data.orders).toEqual([]);
    expect(res.data.message).toMatch(/order number/);
  });

  it("maps a rate limit to RATE_LIMITED", async () => {
    mockFetch([
      { method: "GET", path: `${BASE}/v3/customers`, reply: () => ({ status: 429, body: {} }) },
    ]);
    const res = await server.call("bigcommerce_list_customer_orders", { email: "ana@example.com" });
    expect(res.error.code).toBe("RATE_LIMITED");
  });
});
