import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { BASE, makeOrder, orderRoutes } = require("./fixtures");
const { createFakeServer, mockFetch, verified, NOBODY } = require("./harness");
const { registerRefundTools } = require("../tools/refunds");

let server;
beforeEach(() => {
  server = createFakeServer();
  registerRefundTools(server);
});

const ANA = verified({ email: "ana@example.com" });
const QUOTE_PATH = `${BASE}/v3/orders/100/payment_actions/refund_quotes`;
const REFUND_PATH = `${BASE}/v3/orders/100/payment_actions/refunds`;

const ONLINE = [
  {
    provider_id: "braintree",
    provider_description: "Braintree (card)",
    amount: 60,
    offline: false,
  },
];
const OFFLINE = [
  { provider_id: "storecredit", provider_description: "Store credit", amount: 60, offline: true },
];

function quote(methods = [OFFLINE, ONLINE], total = 60) {
  return {
    method: "POST",
    path: QUOTE_PATH,
    reply: () => ({
      data: {
        order_id: 100,
        total_refund_amount: total,
        total_refund_tax_amount: 0,
        refund_methods: methods,
      },
    }),
  };
}

const refundOk = {
  method: "POST",
  path: REFUND_PATH,
  reply: ({ body }) => ({
    data: {
      id: 55,
      order_id: 100,
      total_amount: 60,
      payments: body.payments.map((p) => ({ ...p, is_declined: false })),
    },
  }),
};

const posts = (calls, path) => calls.filter((c) => c.method === "POST" && c.path === path);

describe("bigcommerce_calculate_refund", () => {
  it("quotes an item refund and shows where the money goes, without refunding", async () => {
    const { calls } = mockFetch(orderRoutes(makeOrder(), { extra: [quote()] }));
    const res = await server.call("bigcommerce_calculate_refund", {
      order_number: "100",
      items: [{ sku: "hood-bl-m", quantity: 1 }],
    });
    expect(res.isError).toBe(false);
    expect(posts(calls, QUOTE_PATH)[0].body.items).toEqual([
      { item_type: "PRODUCT", item_id: 501, quantity: 1 },
    ]);
    expect(posts(calls, REFUND_PATH)).toHaveLength(0);
    expect(res.data).toMatchObject({
      refundAmount: { amount: "60.00", currency: "USD" },
      refundableByApi: true,
      refundTo: [{ provider: "Braintree (card)" }],
      moneyMovedByThisCall: false,
    });
  });

  it("needs the shopper's email/phone when not verified", async () => {
    mockFetch(orderRoutes(makeOrder(), { extra: [quote()] }));
    const res = await server.call(
      "bigcommerce_calculate_refund",
      { order_number: "100", amount: 5 },
      NOBODY,
    );
    expect(res.error.code).toBe("PRECONDITION");
  });
});

describe("bigcommerce_create_refund", () => {
  it("quotes, then refunds to the online method with the quoted payments", async () => {
    const { calls } = mockFetch(orderRoutes(makeOrder(), { extra: [quote(), refundOk] }));
    const res = await server.call(
      "bigcommerce_create_refund",
      { order_number: "100", items: [{ order_product_id: 501, quantity: 1 }], reason: "Too small" },
      ANA,
    );
    expect(res.isError).toBe(false);
    const [refund] = posts(calls, REFUND_PATH);
    expect(refund.body).toEqual({
      items: [{ item_type: "PRODUCT", item_id: 501, quantity: 1, reason: "Too small" }],
      payments: [{ provider_id: "braintree", amount: 60, offline: false }],
    });
    expect(res.data).toMatchObject({
      status: "REFUND_SCHEDULED",
      refundId: 55,
      amount: { amount: "60.00", currency: "USD" },
      moneyMovedByThisCall: true,
    });
    expect(res.data.summary).toBe("Refund of 60.00 USD scheduled for order #100.");
  });

  it("builds shipping and custom-amount items", async () => {
    const { calls } = mockFetch(
      orderRoutes(makeOrder(), { extra: [quote([ONLINE], 15), refundOk] }),
    );
    await server.call(
      "bigcommerce_create_refund",
      { order_number: "100", refund_shipping: true, amount: 5 },
      ANA,
    );
    expect(posts(calls, QUOTE_PATH)[0].body.items).toEqual([
      { item_type: "SHIPPING", item_id: 9, amount: 10 },
      { item_type: "ORDER", item_id: 100, amount: 5 },
    ]);
  });

  it("refuses when only offline methods are offered, without refunding", async () => {
    const { calls } = mockFetch(orderRoutes(makeOrder(), { extra: [quote([OFFLINE]), refundOk] }));
    const res = await server.call(
      "bigcommerce_create_refund",
      { order_number: "100", amount: 5 },
      ANA,
    );
    expect(res.error.code).toBe("PRECONDITION");
    expect(res.error.details.reason).toBe("NO_ONLINE_REFUND_METHOD");
    expect(posts(calls, REFUND_PATH)).toHaveLength(0);
  });

  it("refuses an unpaid order and an amount above what is left", async () => {
    mockFetch(
      orderRoutes(makeOrder({ payment_status: "pending", status_id: 7 }), { extra: [quote()] }),
    );
    const unpaid = await server.call(
      "bigcommerce_create_refund",
      { order_number: "100", amount: 5 },
      ANA,
    );
    expect(unpaid.error.details.reason).toBe("NOT_PAID");

    const { calls } = mockFetch(
      orderRoutes(makeOrder({ refunded_amount: "95.0000" }), { extra: [quote()] }),
    );
    const over = await server.call(
      "bigcommerce_create_refund",
      { order_number: "100", amount: 6 },
      ANA,
    );
    expect(over.error.code).toBe("BAD_INPUT");
    expect(over.text).toMatch(/at most 5.00/);
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(0);
  });

  it("refuses more units than are left on a line", async () => {
    mockFetch(orderRoutes(makeOrder(), { extra: [quote()] }));
    const res = await server.call(
      "bigcommerce_create_refund",
      { order_number: "100", items: [{ sku: "CAP-1", quantity: 2 }] },
      ANA,
    );
    expect(res.error.code).toBe("BAD_INPUT");
  });

  it("refuses an unverified shopper even with the right email", async () => {
    const { calls } = mockFetch(orderRoutes(makeOrder(), { extra: [quote(), refundOk] }));
    const res = await server.call(
      "bigcommerce_create_refund",
      { order_number: "100", amount: 5 },
      NOBODY,
    );
    expect(res.error.code).toBe("PRECONDITION");
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(0);
  });

  it("answers an unverified caller before reading the order: no existence oracle", async () => {
    const { calls } = mockFetch([]);
    const res = await server.call(
      "bigcommerce_create_refund",
      { order_number: "999", amount: 5 },
      NOBODY,
    );
    expect(res.error.details.reason).toBe("VERIFICATION_REQUIRED");
    expect(calls).toHaveLength(0);
  });

  it("reports a gateway decline as PROVIDER_REFUSED", async () => {
    mockFetch(
      orderRoutes(makeOrder(), {
        extra: [
          quote(),
          {
            method: "POST",
            path: REFUND_PATH,
            reply: () => ({
              data: { id: 56, payments: [{ is_declined: true, declined_message: "Card closed" }] },
            }),
          },
        ],
      }),
    );
    const res = await server.call(
      "bigcommerce_create_refund",
      { order_number: "100", amount: 5 },
      ANA,
    );
    expect(res.error.code).toBe("PROVIDER_REFUSED");
    expect(res.text).toMatch(/Card closed/);
  });

  it("never replays the refund POST after a 5xx", async () => {
    const { calls } = mockFetch(
      orderRoutes(makeOrder(), {
        extra: [
          quote(),
          { method: "POST", path: REFUND_PATH, reply: () => ({ status: 503, body: {} }) },
        ],
      }),
    );
    const res = await server.call(
      "bigcommerce_create_refund",
      { order_number: "100", amount: 5 },
      ANA,
    );
    expect(res.error.code).toBe("OUTCOME_UNKNOWN");
    expect(posts(calls, REFUND_PATH)).toHaveLength(1);
  });

  it("surfaces a 422 from BigCommerce as BAD_INPUT", async () => {
    mockFetch(
      orderRoutes(makeOrder(), {
        extra: [
          {
            method: "POST",
            path: QUOTE_PATH,
            reply: () => ({ status: 422, body: { title: "Item not refundable" } }),
          },
        ],
      }),
    );
    const res = await server.call("bigcommerce_calculate_refund", {
      order_number: "100",
      amount: 5,
    });
    expect(res.error.code).toBe("BAD_INPUT");
    expect(res.text).toMatch(/Item not refundable/);
  });
});
