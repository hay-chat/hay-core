import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { BASE, makeOrder, makeAddress, makeShipment, orderRoutes } = require("./fixtures");
const { createFakeServer, mockFetch, verified, NOBODY } = require("./harness");
const { registerOrderTools } = require("../tools/orders");

let server;
beforeEach(() => {
  server = createFakeServer();
  registerOrderTools(server);
});

const writes = (calls) => calls.filter((c) => c.method !== "GET");
const ANA = verified({ email: "ana@example.com" });

describe("bigcommerce_get_order", () => {
  it("merges order, items, shipments and address into one projection", async () => {
    const order = makeOrder({ status_id: 2, status: "Shipped", items_shipped: 2 });
    const { calls } = mockFetch(orderRoutes(order, { shipments: [makeShipment()] }));
    const res = await server.call("bigcommerce_get_order", { order_number: "#100" });
    expect(res.isError).toBe(false);
    expect(calls[0].path).toBe(`${BASE}/v2/orders/100`);
    expect(res.data).toMatchObject({
      orderNumber: 100,
      status: "Shipped",
      payment: { method: "Credit Card", status: "captured", isPaid: true },
      totals: { total: { amount: "100.00", currency: "USD" }, shipping: { amount: "10.00" } },
    });
    expect(res.data.items[0]).toMatchObject({
      sku: "HOOD-BL-M",
      options: ["Size: M"],
      quantity: 1,
    });
    expect(res.data.shipments[0]).toMatchObject({
      carrier: "UPS",
      trackingNumber: "1Z999",
      trackingUrl: "https://track.example/1Z999",
    });
    expect(res.data.supportSummary).toMatchObject({
      hasShipped: true,
      isCancellable: false,
      addressChangeable: false,
      refundableAmount: { amount: "100.00" },
    });
  });

  it("never returns staff notes, IP addresses or cost prices", async () => {
    mockFetch(orderRoutes(makeOrder()));
    const { text } = await server.call("bigcommerce_get_order", { order_number: "100" });
    expect(text).not.toMatch(/VIP customer/);
    expect(text).not.toMatch(/203\.0\.113\.9/);
    expect(text).not.toMatch(/12\.0000/);
  });

  it("reports an unshipped order as cancellable and re-addressable", async () => {
    mockFetch(orderRoutes(makeOrder()));
    const { data } = await server.call("bigcommerce_get_order", { order_number: "100" });
    expect(data.supportSummary).toMatchObject({
      hasShipped: false,
      isCancellable: true,
      addressChangeable: true,
    });
  });

  it("opens the order for a shopper whose email matches", async () => {
    mockFetch(orderRoutes(makeOrder()));
    const res = await server.call(
      "bigcommerce_get_order",
      { order_number: "100", email: " ANA@example.com " },
      NOBODY,
    );
    expect(res.isError).toBe(false);
  });

  it("asks an unverified shopper for their email first, without reading the items", async () => {
    const { calls } = mockFetch(orderRoutes(makeOrder()));
    const res = await server.call("bigcommerce_get_order", { order_number: "100" }, NOBODY);
    expect(res.error.code).toBe("PRECONDITION");
    expect(res.error.details.reason).toBe("IDENTITY_REQUIRED");
    expect(calls.map((c) => c.path)).toEqual([`${BASE}/v2/orders/100`]);
  });

  it("refuses a mismatched email without leaking the order", async () => {
    mockFetch(orderRoutes(makeOrder()));
    const res = await server.call(
      "bigcommerce_get_order",
      { order_number: "100", email: "eve@example.com" },
      NOBODY,
    );
    expect(res.error.code).toBe("PRECONDITION");
    expect(res.text).not.toMatch(/ana@example.com|Silva|Oakland/);
  });

  it("lets the verified account owner in through the account email", async () => {
    const order = makeOrder({
      customer_id: 7,
      billing_address: { ...makeOrder().billing_address, email: "billing@work.example" },
    });
    const { calls } = mockFetch(
      orderRoutes(order, {
        extra: [
          {
            method: "GET",
            path: `${BASE}/v3/customers`,
            reply: () => ({ data: [{ id: 7, email: "ana@example.com", phone: "" }] }),
          },
        ],
      }),
    );
    const res = await server.call("bigcommerce_get_order", { order_number: "100" }, ANA);
    expect(res.isError).toBe(false);
    expect(calls.find((c) => c.path.endsWith("/v3/customers")).query.get("id:in")).toBe("7");
  });

  it("maps an unknown order (404) to NOT_FOUND with a next step", async () => {
    mockFetch([
      {
        method: "GET",
        path: `${BASE}/v2/orders/5`,
        reply: () => ({ status: 404, body: [{ status: 404, message: "not found" }] }),
      },
    ]);
    const res = await server.call("bigcommerce_get_order", { order_number: "5" });
    expect(res.error.code).toBe("NOT_FOUND");
    expect(res.text).toMatch(/bigcommerce_list_customer_orders/);
  });

  it("treats an archived order as not found", async () => {
    mockFetch(orderRoutes(makeOrder({ is_deleted: true })));
    const res = await server.call("bigcommerce_get_order", { order_number: "100" });
    expect(res.error.code).toBe("NOT_FOUND");
  });

  it("rejects a non-number and routes a marketplace reference, without calling the API", async () => {
    const { calls } = mockFetch([]);
    const bad = await server.call("bigcommerce_get_order", { order_number: "abc" });
    expect(bad.error.code).toBe("BAD_INPUT");
    const amazon = await server.call("bigcommerce_get_order", {
      order_number: "701-1234567-1234567",
    });
    expect(amazon.error.code).toBe("NOT_FOUND");
    expect(amazon.error.details).toMatchObject({ marketplace: "amazon" });
    expect(calls).toHaveLength(0);
  });

  it("maps rejected credentials to AUTH_FAILED and a persistent 429 to RATE_LIMITED", async () => {
    mockFetch([
      { method: "GET", path: `${BASE}/v2/orders/100`, reply: () => ({ status: 401, body: {} }) },
    ]);
    expect((await server.call("bigcommerce_get_order", { order_number: "100" })).error.code).toBe(
      "AUTH_FAILED",
    );
    mockFetch([
      { method: "GET", path: `${BASE}/v2/orders/100`, reply: () => ({ status: 429, body: {} }) },
    ]);
    expect((await server.call("bigcommerce_get_order", { order_number: "100" })).error.code).toBe(
      "RATE_LIMITED",
    );
  });
});

describe("bigcommerce_update_shipping_address", () => {
  const NEW = { order_number: "100", street_1: "500 New Ave", zip: "94110", city: "San Francisco" };

  it("merges the changes into the full current address and PUTs it", async () => {
    const order = makeOrder();
    const { calls } = mockFetch(
      orderRoutes(order, {
        extra: [
          {
            method: "PUT",
            path: `${BASE}/v2/orders/100/shipping_addresses/9`,
            reply: ({ body }) => ({ ...makeAddress(), ...body }),
          },
        ],
      }),
    );
    const res = await server.call("bigcommerce_update_shipping_address", NEW, ANA);
    expect(res.isError).toBe(false);
    const [put] = writes(calls);
    expect(put.body).toMatchObject({
      first_name: "Ana",
      last_name: "Silva",
      street_1: "500 New Ave",
      city: "San Francisco",
      zip: "94110",
      state: "California",
      country: "United States",
      country_iso2: "US",
      email: "ana@example.com",
    });
    expect(res.data.summary).toMatch(/500 New Ave, San Francisco, 94110, US/);
    expect(res.data.detail).toMatch(/does not recalculate shipping/);
  });

  it("refuses a shopper who only typed the matching email (writes need a verified owner)", async () => {
    const { calls } = mockFetch(orderRoutes(makeOrder()));
    const res = await server.call(
      "bigcommerce_update_shipping_address",
      { ...NEW, email: "ana@example.com" },
      NOBODY,
    );
    expect(res.error.code).toBe("PRECONDITION");
    expect(res.error.details.reason).toBe("VERIFICATION_REQUIRED");
    expect(writes(calls)).toHaveLength(0);
  });

  it("refuses a verified customer who does not own the order", async () => {
    const { calls } = mockFetch(orderRoutes(makeOrder()));
    const res = await server.call(
      "bigcommerce_update_shipping_address",
      NEW,
      verified({ email: "eve@example.com" }),
    );
    expect(res.error.code).toBe("PRECONDITION");
    expect(writes(calls)).toHaveLength(0);
  });

  it("refuses once a shipment exists", async () => {
    const { calls } = mockFetch(orderRoutes(makeOrder(), { shipments: [makeShipment()] }));
    const res = await server.call("bigcommerce_update_shipping_address", NEW, ANA);
    expect(res.error.code).toBe("PRECONDITION");
    expect(res.text).toMatch(/shipment is recorded/);
    expect(writes(calls)).toHaveLength(0);
  });

  it("refuses a packed order (Awaiting Shipment)", async () => {
    const { calls } = mockFetch(
      orderRoutes(makeOrder({ status_id: 9, status: "Awaiting Shipment" })),
    );
    const res = await server.call("bigcommerce_update_shipping_address", NEW, ANA);
    expect(res.error.code).toBe("PRECONDITION");
    expect(writes(calls)).toHaveLength(0);
  });

  it("asks which address when the order ships to several", async () => {
    const { calls } = mockFetch(
      orderRoutes(makeOrder(), { addresses: [makeAddress(), makeAddress({ id: 10 })] }),
    );
    const res = await server.call("bigcommerce_update_shipping_address", NEW, ANA);
    expect(res.error.code).toBe("BAD_INPUT");
    expect(res.text).toMatch(/shipping_address_id/);
    expect(writes(calls)).toHaveLength(0);
  });

  it("validates input before any request", async () => {
    const { calls } = mockFetch([]);
    expect(
      (await server.call("bigcommerce_update_shipping_address", { order_number: "100" }, ANA)).error
        .code,
    ).toBe("BAD_INPUT");
    expect(
      (
        await server.call(
          "bigcommerce_update_shipping_address",
          { order_number: "100", country_iso2: "USA", country: "US" },
          ANA,
        )
      ).error.code,
    ).toBe("BAD_INPUT");
    expect(
      (
        await server.call(
          "bigcommerce_update_shipping_address",
          { order_number: "100", country_iso2: "CA" },
          ANA,
        )
      ).error.code,
    ).toBe("BAD_INPUT");
    expect(calls).toHaveLength(0);
  });

  it("reports OUTCOME_UNKNOWN when the PUT fails with a 5xx, without retrying", async () => {
    const { calls } = mockFetch(
      orderRoutes(makeOrder(), {
        extra: [
          {
            method: "PUT",
            path: `${BASE}/v2/orders/100/shipping_addresses/9`,
            reply: () => ({ status: 500, body: {} }),
          },
        ],
      }),
    );
    const res = await server.call("bigcommerce_update_shipping_address", NEW, ANA);
    expect(res.error.code).toBe("OUTCOME_UNKNOWN");
    expect(writes(calls)).toHaveLength(1);
  });
});

describe("bigcommerce_cancel_order", () => {
  const ARGS = { order_number: "100", reason: "Ordered the wrong size" };

  it("sets status 5 and appends the reason to the staff notes", async () => {
    const { calls } = mockFetch(
      orderRoutes(makeOrder(), {
        extra: [
          {
            method: "PUT",
            path: `${BASE}/v2/orders/100`,
            reply: () => ({ id: 100, status: "Cancelled" }),
          },
        ],
      }),
    );
    const res = await server.call("bigcommerce_cancel_order", ARGS, ANA);
    expect(res.isError).toBe(false);
    const [put] = writes(calls);
    expect(put.body.status_id).toBe(5);
    expect(put.body.staff_notes).toBe(
      "VIP customer\n[Support assistant] Cancelled at the customer's request: Ordered the wrong size",
    );
    expect(res.data).toMatchObject({ status: "CANCELLED", moneyMovedByThisCall: false });
    expect(res.data.detail).toMatch(/bigcommerce_create_refund/);
  });

  it("says nothing needs refunding when the order was not paid", async () => {
    mockFetch(
      orderRoutes(
        makeOrder({ status_id: 7, status: "Awaiting Payment", payment_status: "pending" }),
        {
          extra: [
            {
              method: "PUT",
              path: `${BASE}/v2/orders/100`,
              reply: () => ({ id: 100, status: "Cancelled" }),
            },
          ],
        },
      ),
    );
    const res = await server.call("bigcommerce_cancel_order", ARGS);
    expect(res.data.detail).toMatch(/nothing needs refunding/);
  });

  it("refuses a shipped order without writing", async () => {
    const { calls } = mockFetch(
      orderRoutes(makeOrder({ status_id: 2, status: "Shipped", items_shipped: 2 }), {
        shipments: [makeShipment()],
      }),
    );
    const res = await server.call("bigcommerce_cancel_order", ARGS, ANA);
    expect(res.error.code).toBe("PRECONDITION");
    expect(writes(calls)).toHaveLength(0);
  });

  it("refuses an already cancelled order", async () => {
    mockFetch(orderRoutes(makeOrder({ status_id: 5, status: "Cancelled" })));
    const res = await server.call("bigcommerce_cancel_order", ARGS, ANA);
    expect(res.error.code).toBe("PRECONDITION");
    expect(res.text).toMatch(/already cancelled/);
  });

  it("refuses an unverified shopper even with the right email", async () => {
    const { calls } = mockFetch(orderRoutes(makeOrder()));
    const res = await server.call("bigcommerce_cancel_order", ARGS, NOBODY);
    expect(res.error.code).toBe("PRECONDITION");
    expect(writes(calls)).toHaveLength(0);
  });

  it("answers an unverified caller before reading the order: no existence oracle", async () => {
    const { calls } = mockFetch([]);
    const unknown = await server.call(
      "bigcommerce_cancel_order",
      { ...ARGS, order_number: "999" },
      NOBODY,
    );
    expect(unknown.error.details.reason).toBe("VERIFICATION_REQUIRED");
    const address = await server.call(
      "bigcommerce_update_shipping_address",
      { order_number: "999", city: "Austin" },
      NOBODY,
    );
    expect(address.error.details.reason).toBe("VERIFICATION_REQUIRED");
    expect(calls).toHaveLength(0);
  });

  it("maps a missing scope on the PUT to SCOPE_MISSING", async () => {
    mockFetch(
      orderRoutes(makeOrder(), {
        extra: [
          {
            method: "PUT",
            path: `${BASE}/v2/orders/100`,
            reply: () => ({ status: 403, body: {} }),
          },
        ],
      }),
    );
    const res = await server.call("bigcommerce_cancel_order", ARGS, ANA);
    expect(res.error.code).toBe("SCOPE_MISSING");
  });
});
