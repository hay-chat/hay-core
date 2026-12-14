import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createFakeServer, mockShopify, verified, NOBODY } = require("./harness");
const { registerOrderTools } = require("../tools/orders");

// Regression: a shopper gave order #1002 with the WRONG email and the lookup
// result carried the real owner's email, which the model then quoted.
describe("order lookups return no PII unless the shopper is matched to the order", () => {
  const order = {
    id: "gid://shopify/Order/1002",
    name: "#1002",
    email: "real.owner@example.com",
    phone: "+5511987654321",
    shippingAddress: {
      address1: "Rua Real 10",
      city: "Lisboa",
      firstName: "Real",
      lastName: "Owner",
      phone: "+5511987654321",
    },
    customer: {
      id: "gid://shopify/Customer/9",
      displayName: "Real Owner",
      defaultEmailAddress: { emailAddress: "real.owner@example.com" },
    },
    fulfillments: [],
    lineItems: { edges: [] },
  };
  const handlers = {
    GetOrder: () => ({ order, shop: null }),
    GetOrderByName: () => ({ orders: { edges: [{ node: order }] }, shop: null }),
  };
  const PII = /real\.owner|Real|Owner|Rua|Lisboa|987654321/i;

  for (const [tool, args] of [
    ["shopify_get_order", { order_id: "1002" }],
    ["shopify_get_order_by_name", { name: "#1002" }],
  ]) {
    it(`${tool}: a wrong email gets an error with none of the order's PII`, async () => {
      mockShopify(handlers);
      const server = createFakeServer();
      registerOrderTools(server);
      const res = await server.call(tool, { ...args, email: "someone.else@example.com" }, NOBODY);
      expect(res.isError).toBe(true);
      expect(res.data.details).toMatchObject({ reason: "IDENTITY_MISMATCH" });
      expect(res.text).not.toMatch(PII);
    });

    it(`${tool}: no email asks for one and returns nothing`, async () => {
      mockShopify(handlers);
      const server = createFakeServer();
      registerOrderTools(server);
      const res = await server.call(tool, args, NOBODY);
      expect(res.isError).toBe(true);
      expect(res.text).not.toMatch(PII);
    });

    it(`${tool}: the right email gets the order`, async () => {
      mockShopify(handlers);
      const server = createFakeServer();
      registerOrderTools(server);
      const res = await server.call(tool, { ...args, email: " REAL.owner@example.com " }, NOBODY);
      expect(res.isError).toBe(false);
      expect(res.data.name).toBe("#1002");
    });
  }
});

// Changing an order or a customer record follows the same rule as reading one.
describe("order and customer changes are bound to the record's owner", () => {
  const { registerCustomerTools } = require("../tools/customers");
  const { registerReturnTools } = require("../tools/returns");
  const contacts = {
    email: "real.owner@example.com",
    phone: null,
    shippingAddress: { phone: null },
    customer: { defaultEmailAddress: { emailAddress: "real.owner@example.com" } },
  };
  const PII = /real\.owner|Real|Owner|Rua|Lisboa/i;
  const ORDER_WRITES = [
    ["shopify_update_order_shipping_address", { order_id: "1002", address: { city: "Porto" } }],
    ["shopify_cancel_order", { order_id: "1002", reason: "CUSTOMER", restock: true }],
    [
      "shopify_create_refund",
      {
        order_id: "1002",
        currency: "EUR",
        idempotency_key: "0b0f6a52-7d0c-4f0e-9b9e-1c5f0a3f2b11",
      },
    ],
    ["shopify_add_order_note", { order_id: "1002", note: "hello" }],
    // Not a change, but it reads the order's items and amounts: same rule.
    ["shopify_calculate_refund", { order_id: "1002", suggest_full_refund: true }],
  ];
  const register = () => {
    const server = createFakeServer();
    registerOrderTools(server);
    registerCustomerTools(server);
    return server;
  };

  it.each(ORDER_WRITES)(
    "%s asks an unverified shopper for the order's email",
    async (tool, args) => {
      const { calls } = mockShopify({ OrderContacts: () => ({ order: contacts }) });
      const res = await register().call(tool, args, NOBODY);
      expect(res.isError).toBe(true);
      expect(res.data.details).toMatchObject({ reason: "IDENTITY_REQUIRED" });
      expect(res.text).not.toMatch(PII);
      expect(calls.map((call) => call.op)).toEqual(["OrderContacts"]);
    },
  );

  it.each(ORDER_WRITES)("%s refuses an email that is not on the order", async (tool, args) => {
    const { calls } = mockShopify({ OrderContacts: () => ({ order: contacts }) });
    const res = await register().call(tool, { ...args, email: "eve@example.com" }, NOBODY);
    expect(res.data.details).toMatchObject({ reason: "IDENTITY_MISMATCH" });
    expect(res.text).not.toMatch(PII);
    expect(calls.map((call) => call.op)).toEqual(["OrderContacts"]);
  });

  it("refuses a verified customer changing someone else's order", async () => {
    const { calls } = mockShopify({ OrderContacts: () => ({ order: contacts }) });
    const eve = verified({ email: "eve@example.com" });
    const res = await register().call("shopify_add_order_note", ORDER_WRITES[3][1], eve);
    expect(res.isError).toBe(true);
    expect(calls.map((call) => call.op)).toEqual(["OrderContacts"]);
  });

  it("lets the verified owner through to the change", async () => {
    const { calls } = mockShopify({
      OrderContacts: () => ({ order: contacts }),
    });
    const owner = verified({ email: "real.owner@example.com" });
    await register().call("shopify_add_order_note", ORDER_WRITES[3][1], owner);
    expect(calls.length).toBeGreaterThan(1);
  });

  it.each([
    ["shopify_update_customer", { customerId: "9", firstName: "Eve" }],
    [
      "shopify_update_customer_address",
      { customerId: "9", addressId: "gid://shopify/MailingAddress/1", address: { city: "Porto" } },
    ],
  ])("%s runs only for staff or the verified customer it belongs to", async (tool, args) => {
    const handlers = {
      CustomerContacts: () => ({
        customer: { defaultEmailAddress: { emailAddress: "real.owner@example.com" } },
      }),
    };
    let { calls } = mockShopify(handlers);
    const anonymous = await register().call(tool, args, NOBODY);
    expect(anonymous.isError).toBe(true);
    expect(calls).toHaveLength(0);

    ({ calls } = mockShopify(handlers));
    const other = await register().call(tool, args, verified({ email: "eve@example.com" }));
    expect(other.isError).toBe(true);
    expect(calls.map((call) => call.op)).toEqual(["CustomerContacts"]);
  });

  it("shopify_get_returnable_items follows the same rule", async () => {
    const server = createFakeServer();
    registerReturnTools(server);
    const { calls } = mockShopify({ OrderContacts: () => ({ order: contacts }) });
    const res = await server.call("shopify_get_returnable_items", { order_id: "1002" }, NOBODY);
    expect(res.isError).toBe(true);
    expect(res.data.details).toMatchObject({ reason: "IDENTITY_REQUIRED" });
    expect(calls.map((call) => call.op)).toEqual(["OrderContacts"]);
  });

  it("shopify_create_return follows the same rule", async () => {
    const server = createFakeServer();
    registerReturnTools(server);
    const { calls } = mockShopify({ OrderContacts: () => ({ order: contacts }) });
    const shape = server.tools.get("shopify_create_return").shape;
    expect(Object.keys(shape)).toEqual(expect.arrayContaining(["email", "phone"]));
    const res = await server.tools
      .get("shopify_create_return")
      .handler({ order_id: "1002" }, { _meta: { "chat.hay/customer": NOBODY } });
    expect(res.isError).toBe(true);
    expect(calls.map((call) => call.op)).toEqual(["OrderContacts"]);
  });
});
