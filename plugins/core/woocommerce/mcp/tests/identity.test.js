import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch, verified, NOBODY } = require("./harness");
const { registerCustomerTools } = require("../tools/customers");
const toolRisk = require("../tool-risk");

process.env.WORDPRESS_SITE_URL = "https://store.test";
process.env.WOOCOMMERCE_CONSUMER_KEY = "ck";
process.env.WOOCOMMERCE_CONSUMER_SECRET = "cs";

// Customer lookups answer only for the customer Hay.chat verified (see @hay/plugin-sdk/identity).
const LOOKUPS = [
  ["woocommerce_find_customer", { email: "bruno@example.com" }],
  ["woocommerce_list_customer_orders", { email: "bruno@example.com" }],
];

let server;
beforeEach(() => {
  server = createFakeServer();
  registerCustomerTools(server);
});

describe("customer lookups are bound to the verified customer", () => {
  it("declares the lookups as customer data", () => {
    expect(toolRisk.customerData).toEqual(expect.arrayContaining(LOOKUPS.map(([name]) => name)));
  });

  it.each(LOOKUPS)("%s refuses when nobody is verified", async (name, args) => {
    const { calls } = mockFetch([]);
    const res = await server.call(name, args, NOBODY);
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/not verified/);
    expect(calls).toHaveLength(0);
  });

  it.each(LOOKUPS)("%s refuses another person's email", async (name, args) => {
    const { calls } = mockFetch([]);
    const res = await server.call(name, args, verified({ email: "ana@example.com" }));
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/not the verified customer/);
    expect(calls).toHaveLength(0);
  });

  const CHANGES = [
    ["woocommerce_update_customer", { email: "bruno@example.com", first_name: "Eve" }],
    [
      "woocommerce_update_customer_address",
      { email: "bruno@example.com", address_type: "shipping", address: { city: "Porto" } },
    ],
  ];

  it.each(CHANGES)("%s refuses when nobody is verified", async (name, args) => {
    const { calls } = mockFetch([]);
    const res = await server.call(name, args, NOBODY);
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/not verified/);
    expect(calls).toHaveLength(0);
  });

  it.each(CHANGES)("%s refuses another person's account", async (name, args) => {
    const { calls } = mockFetch([]);
    const res = await server.call(name, args, verified({ email: "ana@example.com" }));
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/not the verified customer/);
    expect(calls).toHaveLength(0);
  });
});

describe("orders found by phone", () => {
  const order = (phone) => ({
    id: 1,
    number: "1",
    billing: { email: "bruno@example.com", phone },
    line_items: [],
  });
  const find = (stored) => {
    mockFetch([{ path: /\/orders$/, reply: () => [order(stored)] }]);
    return server.call(
      "woocommerce_find_customer",
      { phone: "+5521987654321" },
      verified({ phone: "+5521987654321" }),
    );
  };

  it("ignores a number that only shares its last digits", async () => {
    expect((await find("+55 (11) 98765-4321")).data.found).toBe(false);
  });

  it.each(["+55 (21) 98765-4321", "98765-4321"])("keeps the same number (%s)", async (stored) => {
    expect((await find(stored)).data.found).toBe(true);
  });
});
