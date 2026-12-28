import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createFakeServer, mockShopify, verified, STAFF, NOBODY } = require("./harness");
const { registerOrderTools, cancelBlocker, enrichOrder } = require("../tools/orders");
const { registerFulfillmentTools } = require("../tools/fulfillments");

const ORDER_GID = "gid://shopify/Order/1001";

function unfulfilledOrder(overrides = {}) {
  return {
    id: ORDER_GID,
    name: "#1001",
    cancelledAt: null,
    displayFulfillmentStatus: "UNFULFILLED",
    fulfillments: [],
    ...overrides,
  };
}

let server;
beforeEach(() => {
  server = createFakeServer();
  registerOrderTools(server);
  registerFulfillmentTools(server);
});

describe("cancelBlocker", () => {
  it("allows unfulfilled, scheduled and on-hold orders", () => {
    for (const status of ["UNFULFILLED", "SCHEDULED", "ON_HOLD"]) {
      expect(cancelBlocker(unfulfilledOrder({ displayFulfillmentStatus: status }))).toBeNull();
    }
  });

  it("ignores cancelled or failed fulfillments", () => {
    const order = unfulfilledOrder({
      fulfillments: [
        { status: "CANCELLED", displayStatus: "CANCELED" },
        { status: "FAILURE", displayStatus: "FAILURE" },
      ],
    });
    expect(cancelBlocker(order)).toBeNull();
  });

  it("refuses when any fulfillment shipped, even if the order reads partially fulfilled", () => {
    const order = unfulfilledOrder({
      displayFulfillmentStatus: "PARTIALLY_FULFILLED",
      fulfillments: [{ status: "SUCCESS", displayStatus: "IN_TRANSIT" }],
    });
    expect(cancelBlocker(order)).toMatchObject({
      reason: "ALREADY_SHIPPED",
      fulfillmentStatuses: ["IN_TRANSIT"],
    });
  });

  it("refuses an order handed to a fulfillment service", () => {
    expect(
      cancelBlocker(unfulfilledOrder({ displayFulfillmentStatus: "IN_PROGRESS" })),
    ).toMatchObject({ reason: "FULFILLMENT_IN_PROGRESS" });
  });

  it("refuses an already-cancelled order", () => {
    expect(cancelBlocker(unfulfilledOrder({ cancelledAt: "2026-10-01T00:00:00Z" }))).toMatchObject({
      reason: "ALREADY_CANCELLED",
    });
  });
});

describe("shopify_cancel_order", () => {
  const paidOrder = (overrides = {}) =>
    unfulfilledOrder({
      displayFinancialStatus: "PAID",
      paymentGatewayNames: ["shopify_payments"],
      ...overrides,
    });
  const CANCEL_OK = {
    orderCancel: {
      job: { id: "gid://shopify/Job/1", done: false },
      orderCancelUserErrors: [],
      userErrors: [],
    },
  };

  it("refuses a shipped order with a structured PRECONDITION error and never calls orderCancel", async () => {
    const { calls } = mockShopify({
      CheckCancellable: () => ({
        order: paidOrder({
          displayFulfillmentStatus: "FULFILLED",
          fulfillments: [{ status: "SUCCESS", displayStatus: "IN_TRANSIT" }],
        }),
      }),
    });
    const res = await server.call("shopify_cancel_order", {
      order_id: "1001",
      reason: "CUSTOMER",
      restock: true,
    });
    expect(res.isError).toBe(true);
    expect(res.data).toMatchObject({
      code: "PRECONDITION",
      retryable: false,
      details: { reason: "ALREADY_SHIPPED", fulfillmentStatuses: ["IN_TRANSIT"] },
    });
    expect(res.data.message).toMatch(/already shipped/);
    expect(calls.map((c) => c.op)).toEqual(["CheckCancellable"]);
    expect(calls[0].variables).toEqual({ id: ORDER_GID });
  });

  it("returns NOT_FOUND for an unknown order", async () => {
    mockShopify({
      CheckCancellable: () => ({ order: null }),
      ProbeCustomer: () => ({ customer: null }),
    });
    const res = await server.call("shopify_cancel_order", {
      order_id: "1001",
      reason: "CUSTOMER",
      restock: true,
    });
    expect(res.data).toMatchObject({ code: "NOT_FOUND" });
  });

  it("refunds by default an unfulfilled order paid with one payment method", async () => {
    const { calls } = mockShopify({
      CheckCancellable: () => ({ order: paidOrder() }),
      CancelOrder: () => CANCEL_OK,
    });
    const res = await server.call("shopify_cancel_order", {
      order_id: "1001",
      reason: "CUSTOMER",
      restock: true,
    });
    expect(res.isError).toBe(false);
    expect(res.data.status).toBe("CANCELLATION_ACCEPTED");
    const cancel = calls.find((c) => c.op === "CancelOrder");
    expect(cancel.variables).toEqual({
      orderId: ORDER_GID,
      reason: "CUSTOMER",
      restock: true,
      refundMethod: { originalPaymentMethodsRefund: true },
      notify: null,
      note: null,
    });
    // Documented 2026-04 argument names.
    expect(cancel.query).toMatch(/refundMethod: \$refundMethod/);
    expect(cancel.query).toMatch(/notifyCustomer: \$notify/);
    expect(cancel.query).toMatch(/staffNote: \$note/);
  });

  it("refuses to guess the refund for a split, partial or unpaid order", async () => {
    for (const overrides of [
      { paymentGatewayNames: ["gift_card", "shopify_payments"] },
      { displayFinancialStatus: "PARTIALLY_PAID" },
      { displayFulfillmentStatus: "ON_HOLD" },
    ]) {
      const { calls } = mockShopify({
        CheckCancellable: () => ({ order: paidOrder(overrides) }),
        CancelOrder: () => CANCEL_OK,
      });
      const res = await server.call("shopify_cancel_order", {
        order_id: "1001",
        reason: "CUSTOMER",
        restock: true,
      });
      expect(res.isError).toBe(true);
      expect(res.data).toMatchObject({
        code: "BAD_INPUT",
        details: { reason: "REFUND_CHOICE_REQUIRED" },
      });
      expect(calls.map((c) => c.op)).toEqual(["CheckCancellable"]);
    }
  });

  it("cancels without a refund when the agent passes false", async () => {
    const { calls } = mockShopify({
      CheckCancellable: () => ({
        order: paidOrder({ paymentGatewayNames: ["gift_card", "shopify_payments"] }),
      }),
      CancelOrder: () => CANCEL_OK,
    });
    await server.call("shopify_cancel_order", {
      order_id: "1001",
      reason: "CUSTOMER",
      restock: true,
      refund_to_original_payment: false,
    });
    const cancel = calls.find((c) => c.op === "CancelOrder");
    expect(cancel.variables.refundMethod).toEqual({ originalPaymentMethodsRefund: false });
  });

  it("passes originalPaymentMethodsRefund: true when a refund is requested", async () => {
    const { calls } = mockShopify({
      CheckCancellable: () => ({
        order: paidOrder({ displayFulfillmentStatus: "ON_HOLD" }),
      }),
      CancelOrder: () => CANCEL_OK,
    });
    await server.call("shopify_cancel_order", {
      order_id: ORDER_GID,
      reason: "CUSTOMER",
      restock: false,
      refund_to_original_payment: true,
      notify_customer: true,
      staff_note: "Customer changed their mind",
    });
    const cancel = calls.find((c) => c.op === "CancelOrder");
    expect(cancel.variables).toMatchObject({
      refundMethod: { originalPaymentMethodsRefund: true },
      notify: true,
      note: "Customer changed their mind",
    });
  });

  it("still surfaces Shopify's own refusal", async () => {
    mockShopify({
      CheckCancellable: () => ({ order: paidOrder() }),
      CancelOrder: () => ({
        orderCancel: {
          job: null,
          orderCancelUserErrors: [{ field: null, message: "Has open return", code: "INVALID" }],
          userErrors: [],
        },
      }),
    });
    const res = await server.call("shopify_cancel_order", {
      order_id: "1001",
      reason: "CUSTOMER",
      restock: true,
    });
    expect(res.isError).toBe(true);
    expect(res.data).toMatchObject({
      code: "PROVIDER_REFUSED",
      message: "Shopify refused: Has open return",
    });
  });
});

describe("shopify_create_refund currency (B4)", () => {
  const refundable = {
    order: {
      id: ORDER_GID,
      name: "#1001",
      refundable: true,
      netPaymentSet: { shopMoney: { amount: "50.00", currencyCode: "BRL" } },
    },
  };

  it("refuses a currency that is not the order's, before refunding", async () => {
    const { calls } = mockShopify({ CheckRefundable: () => refundable });
    const res = await server.call("shopify_create_refund", {
      order_id: "1001",
      currency: "USD",
      idempotency_key: "11111111-1111-4111-8111-111111111111",
    });
    expect(res.isError).toBe(true);
    expect(res.data).toMatchObject({
      code: "BAD_INPUT",
      details: { reason: "CURRENCY_MISMATCH", currency: "BRL" },
    });
    expect(calls.map((c) => c.op)).toEqual(["CheckRefundable"]);
  });
});

describe("shopify_add_order_note", () => {
  it("appends to the existing note instead of replacing it", async () => {
    const { calls } = mockShopify({
      GetOrderNote: () => ({ order: { id: ORDER_GID, name: "#1001", note: "Gift wrap please" } }),
      AddOrderNote: (vars) => ({
        orderUpdate: { order: { id: ORDER_GID, note: vars.note }, userErrors: [] },
      }),
    });
    const res = await server.call("shopify_add_order_note", {
      order_id: "1001",
      note: "  Customer asked about delivery date.  ",
    });
    expect(res.isError).toBe(false);
    const update = calls.find((c) => c.op === "AddOrderNote");
    expect(update.variables).toEqual({
      id: ORDER_GID,
      note: "Gift wrap please\n\nCustomer asked about delivery date.",
    });
    expect(res.data).toMatchObject({ appended: true });
  });

  it("writes the note as-is when the order has none", async () => {
    const { calls } = mockShopify({
      GetOrderNote: () => ({ order: { id: ORDER_GID, name: "#1001", note: null } }),
      AddOrderNote: (vars) => ({
        orderUpdate: { order: { id: ORDER_GID, note: vars.note }, userErrors: [] },
      }),
    });
    await server.call("shopify_add_order_note", { order_id: "1001", note: "First note" });
    expect(calls.find((c) => c.op === "AddOrderNote").variables.note).toBe("First note");
  });

  it("does not append the same text twice on a retry", async () => {
    const { calls } = mockShopify({
      GetOrderNote: () => ({
        order: { id: ORDER_GID, name: "#1001", note: "Old\n\nCustomer asked about delivery date." },
      }),
    });
    const res = await server.call("shopify_add_order_note", {
      order_id: "1001",
      note: "Customer asked about delivery date.",
    });
    expect(res.data).toMatchObject({ appended: false, alreadyPresent: true });
    expect(calls.map((c) => c.op)).toEqual(["GetOrderNote"]);
  });

  it("refuses an empty note without calling Shopify", async () => {
    const { calls } = mockShopify({});
    const res = await server.call("shopify_add_order_note", { order_id: "1001", note: "   " });
    expect(res.data).toMatchObject({ code: "BAD_INPUT" });
    expect(calls).toHaveLength(0);
  });

  it("returns NOT_FOUND for an unknown order", async () => {
    mockShopify({
      GetOrderNote: () => ({ order: null }),
      ProbeCustomer: () => ({ customer: null }),
    });
    const res = await server.call("shopify_add_order_note", { order_id: "999", note: "x" });
    expect(res.data).toMatchObject({ code: "NOT_FOUND" });
  });
});

describe("shopify_get_order_tracking", () => {
  it("returns NOT_FOUND instead of null for an unknown order", async () => {
    mockShopify({
      GetOrderTracking: () => ({ order: null }),
      ProbeCustomer: () => ({ customer: null }),
    });
    const res = await server.call("shopify_get_order_tracking", { order_id: "999" });
    expect(res.isError).toBe(true);
    expect(res.data).toMatchObject({ code: "NOT_FOUND" });
    expect(res.data.message).toMatch(/Order 999 not found/);
  });

  it("names the customer when a customer id was passed by mistake", async () => {
    mockShopify({
      GetOrderTracking: () => ({ order: null }),
      ProbeCustomer: () => ({ customer: { id: "gid://shopify/Customer/7", displayName: "Ana" } }),
    });
    const res = await server.call("shopify_get_order_tracking", { order_id: "7" });
    expect(res.data).toMatchObject({ code: "NOT_FOUND" });
    expect(res.data.message).toMatch(/belongs to customer "Ana"/);
  });

  it("says NOT_SHIPPED when nothing has shipped", async () => {
    mockShopify({
      GetOrderTracking: () => ({
        order: {
          id: ORDER_GID,
          name: "#1001",
          displayFulfillmentStatus: "UNFULFILLED",
          fulfillments: [],
        },
      }),
    });
    const res = await server.call("shopify_get_order_tracking", { order_id: "1001" });
    expect(res.data).toMatchObject({ trackingState: "NOT_SHIPPED", trackingSummary: [] });
  });

  it("says SHIPPED_NO_TRACKING when shipped without a tracking number", async () => {
    mockShopify({
      GetOrderTracking: () => ({
        order: {
          id: ORDER_GID,
          name: "#1001",
          displayFulfillmentStatus: "FULFILLED",
          fulfillments: [{ status: "SUCCESS", displayStatus: "FULFILLED", trackingInfo: [] }],
        },
      }),
    });
    const res = await server.call("shopify_get_order_tracking", { order_id: "1001" });
    expect(res.data.trackingState).toBe("SHIPPED_NO_TRACKING");
  });

  it("flattens tracking info", async () => {
    mockShopify({
      GetOrderTracking: () => ({
        order: {
          id: ORDER_GID,
          name: "#1001",
          displayFulfillmentStatus: "FULFILLED",
          fulfillments: [
            {
              status: "SUCCESS",
              displayStatus: "IN_TRANSIT",
              deliveredAt: null,
              estimatedDeliveryAt: "2026-10-30T00:00:00Z",
              trackingInfo: [{ number: "1Z999", url: "https://ups.test/1Z999", company: "UPS" }],
            },
          ],
        },
      }),
    });
    const res = await server.call("shopify_get_order_tracking", { order_id: "1001" });
    expect(res.data.trackingState).toBe("HAS_TRACKING");
    expect(res.data.trackingSummary).toEqual([
      {
        status: "SUCCESS",
        displayStatus: "IN_TRANSIT",
        deliveredAt: null,
        estimatedDeliveryAt: "2026-10-30T00:00:00Z",
        number: "1Z999",
        url: "https://ups.test/1Z999",
        company: "UPS",
      },
    ]);
  });
});

describe("shopify_get_order supportSummary", () => {
  it("marks a partially shipped order as not cancellable", async () => {
    mockShopify({
      GetOrder: () => ({
        order: {
          ...unfulfilledOrder({
            displayFulfillmentStatus: "PARTIALLY_FULFILLED",
            fulfillments: [{ status: "SUCCESS", displayStatus: "IN_TRANSIT", deliveredAt: null }],
          }),
          closedAt: null,
          refundable: true,
          netPaymentSet: { shopMoney: { amount: "10.00", currencyCode: "USD" } },
          lineItems: { edges: [] },
        },
      }),
    });
    const res = await server.call("shopify_get_order", { order_id: "1001" }, STAFF);
    expect(res.data.supportSummary).toMatchObject({
      isCancellable: false,
      addressChangeable: false,
    });
  });
});

describe("shopify_get_order payment and source fields (D10-1)", () => {
  it("requests and flattens transactions, refunds, sourceName, tags and custom attributes", async () => {
    const { calls } = mockShopify({
      GetOrder: () => ({
        order: unfulfilledOrder({
          refundable: true,
          lineItems: { edges: [] },
          sourceName: "bling",
          tags: ["mercadolivre"],
          customAttributes: [{ key: "cpf", value: "000" }],
          paymentGatewayNames: ["Mercado Pago"],
          transactions: [
            {
              id: "gid://shopify/OrderTransaction/1",
              kind: "SALE",
              status: "SUCCESS",
              gateway: "mercado_pago",
              formattedGateway: "Mercado Pago",
              paymentId: "123456789",
              processedAt: "2026-10-01T10:00:00Z",
              amountSet: { shopMoney: { amount: "99.90", currencyCode: "BRL" } },
            },
          ],
          refunds: [
            {
              id: "gid://shopify/Refund/9",
              createdAt: "2026-10-03T12:00:00Z",
              note: null,
              totalRefundedSet: { shopMoney: { amount: "10.00", currencyCode: "BRL" } },
            },
          ],
        }),
      }),
    });
    const res = await server.call("shopify_get_order", { order_id: "1001" }, STAFF);
    for (const field of [
      "sourceName",
      "paymentGatewayNames",
      "paymentId",
      "createdAt",
      "customAttributes",
    ]) {
      expect(calls[0].query).toContain(field);
    }
    expect(res.data).toMatchObject({
      sourceName: "bling",
      tags: ["mercadolivre"],
      customAttributes: [{ key: "cpf", value: "000" }],
      paymentGatewayNames: ["Mercado Pago"],
      transactions: [
        {
          formattedGateway: "Mercado Pago",
          paymentId: "123456789",
          amount: { amount: "99.90", currencyCode: "BRL" },
        },
      ],
      refunds: [{ createdAt: "2026-10-03T12:00:00Z", totalRefunded: { amount: "10.00" } }],
    });
    expect(res.data.transactions[0].amountSet).toBeUndefined();
  });

  it("defaults missing payment fields to empty values", async () => {
    mockShopify({ GetOrder: () => ({ order: unfulfilledOrder({ lineItems: { edges: [] } }) }) });
    const res = await server.call("shopify_get_order", { order_id: "1001" }, STAFF);
    expect(res.data).toMatchObject({
      sourceName: null,
      tags: [],
      customAttributes: [],
      paymentGatewayNames: [],
      transactions: [],
      refunds: [],
    });
  });
});

describe("supportSummary.tracking (D6-9)", () => {
  const now = new Date("2026-10-28T12:00:00Z");
  const fulfillment = (overrides) => ({
    status: "SUCCESS",
    displayStatus: "IN_TRANSIT",
    createdAt: "2026-10-10T00:00:00Z",
    deliveredAt: null,
    events: { edges: [] },
    ...overrides,
  });
  const order = (fulfillments, countryCode = "BR") => ({
    id: ORDER_GID,
    name: "#1001",
    displayFulfillmentStatus: "FULFILLED",
    shippingAddress: { countryCode },
    fulfillments,
    lineItems: { edges: [] },
  });

  it("flags a shipment whose latest Fulfillment event is older than the threshold", () => {
    const e = enrichOrder(
      order([
        fulfillment({
          events: {
            edges: [{ node: { happenedAt: "2026-10-20T00:00:00Z", status: "IN_TRANSIT" } }],
          },
        }),
      ]),
      "BR",
      now,
    );
    expect(e.supportSummary.tracking).toMatchObject({
      isStale: true,
      staleReason: "NO_CARRIER_UPDATE",
      lastEventAt: "2026-10-20T00:00:00Z",
      daysSinceLastUpdate: 8,
    });
    expect(e.fulfillments[0].lastEvent).toEqual({
      happenedAt: "2026-10-20T00:00:00Z",
      status: "IN_TRANSIT",
    });
  });

  it("is not stale while events keep coming, or once delivered", () => {
    const moving = fulfillment({
      events: { edges: [{ node: { happenedAt: "2026-10-27T00:00:00Z" } }] },
    });
    expect(enrichOrder(order([moving]), "BR", now).supportSummary.tracking.isStale).toBe(false);
    const delivered = fulfillment({ displayStatus: "DELIVERED" });
    expect(enrichOrder(order([delivered]), "BR", now).supportSummary.tracking.isStale).toBe(false);
  });

  it("gives international shipments the 10-day threshold", () => {
    const e = enrichOrder(
      order([fulfillment({ createdAt: "2026-10-21T00:00:00Z" })], "PT"),
      "BR",
      now,
    );
    expect(e.supportSummary.tracking).toMatchObject({ international: true, isStale: false });
  });

  it("asks Shopify for the shop country and the latest fulfillment event", async () => {
    const { calls } = mockShopify({
      GetOrder: () => ({
        order: order([]),
        shop: { billingAddress: { countryCodeV2: "BR" } },
      }),
    });
    await server.call("shopify_get_order", { order_id: "1001" }, STAFF);
    expect(calls[0].query).toContain("sortKey: HAPPENED_AT");
    expect(calls[0].query).toContain("countryCodeV2");
  });
});

describe("marketplace orders in not-found (D10-6)", () => {
  it("routes a Shopee order name to the marketplace", async () => {
    mockShopify({ GetOrderByName: () => ({ orders: { nodes: [], edges: [] }, shop: null }) });
    const server = createFakeServer();
    registerOrderTools(server);
    const res = await server.call("shopify_get_order_by_name", { name: "240512AB12CD34" }, STAFF);
    expect(res.isError).toBe(true);
    expect(res.data.code).toBe("NOT_FOUND");
    expect(res.data.details).toMatchObject({ marketplace: "shopee" });
  });
});

describe("order lookups as customers phrase them (haychat-2, 2026-10-29)", () => {
  const found = {
    orders: { edges: [{ node: { id: "gid://shopify/Order/5", name: "#1005" } }] },
    shop: null,
  };

  it('finds "1005" as "#1005"', async () => {
    const { calls } = mockShopify({
      GetOrderByName: (vars) =>
        vars.query === 'name:"#1005"' ? found : { orders: { edges: [] }, shop: null },
    });
    const server = createFakeServer();
    registerOrderTools(server);
    const res = await server.call("shopify_get_order_by_name", { name: "1005" }, STAFF);
    expect(res.isError).toBe(false);
    expect(calls.map((c) => c.variables.query)).toEqual(['name:"#1005"']);
  });

  it("warns that orders older than 60 days are invisible without read_all_orders", async () => {
    mockShopify({
      GetOrderByName: () => ({ orders: { edges: [] }, shop: null }),
      AppScopes: () => ({
        currentAppInstallation: { accessScopes: [{ handle: "read_orders" }] },
      }),
    });
    const server = createFakeServer();
    registerOrderTools(server);
    const res = await server.call("shopify_get_order_by_name", { name: "#1005" }, STAFF);
    expect(res.data.code).toBe("NOT_FOUND");
    expect(res.data.message).toMatch(/last 60 days/);
  });

  it("does not warn when the app can read all orders", async () => {
    mockShopify({
      GetOrderByName: () => ({ orders: { edges: [] }, shop: null }),
      AppScopes: () => ({
        currentAppInstallation: { accessScopes: [{ handle: "read_all_orders" }] },
      }),
    });
    const server = createFakeServer();
    registerOrderTools(server);
    const res = await server.call("shopify_get_order_by_name", { name: "#1005" }, STAFF);
    expect(res.data.message).not.toMatch(/60 days/);
  });

  it("lists a customer's orders from their email", async () => {
    const { calls } = mockShopify({
      FindCustomerByEmail: () => ({
        customers: { edges: [{ node: { id: "gid://shopify/Customer/9" } }] },
      }),
      ListCustomerOrders: () => ({
        customer: {
          defaultEmailAddress: { emailAddress: "russel.winfield@example.com" },
          orders: { edges: [], pageInfo: {} },
        },
      }),
    });
    const server = createFakeServer();
    registerOrderTools(server);
    const res = await server.call(
      "shopify_list_customer_orders",
      { customer_id: "Russel.winfield@example.com" },
      verified({ email: "russel.winfield@example.com" }),
    );
    expect(res.isError).toBe(false);
    expect(calls[0].variables.query).toBe('email:"russel.winfield@example.com"');
    expect(calls[1].variables.id).toBe("gid://shopify/Customer/9");
  });
});

describe("shopify_get_order_tracking answers only for the order's owner", () => {
  const order = () => ({
    order: {
      id: ORDER_GID,
      name: "#1001",
      email: "ana@example.com",
      displayFulfillmentStatus: "FULFILLED",
      fulfillments: [
        { status: "SUCCESS", trackingInfo: [{ number: "1Z999", url: null, company: "UPS" }] },
      ],
    },
  });

  it("asks an unverified shopper for the email or phone on the order", async () => {
    mockShopify({ GetOrderTracking: order });
    const res = await server.call("shopify_get_order_tracking", { order_id: "1001" }, NOBODY);
    expect(res.isError).toBe(true);
    expect(res.data.details.reason).toBe("IDENTITY_REQUIRED");
    expect(res.text).not.toMatch(/1Z999|ana@/);
  });

  it("answers for the matching email without returning the order's contacts", async () => {
    mockShopify({ GetOrderTracking: order });
    const res = await server.call(
      "shopify_get_order_tracking",
      { order_id: "1001", email: "ANA@example.com" },
      NOBODY,
    );
    expect(res.data.trackingState).toBe("HAS_TRACKING");
    expect(res.text).not.toMatch(/ana@/i);
  });
});

describe("shopify order not-found", () => {
  const probe = () => ({ customer: { id: "gid://shopify/Customer/7", displayName: "Ana Silva" } });

  it.each([
    ["shopify_get_order", "GetOrder"],
    ["shopify_get_order_tracking", "GetOrderTracking"],
  ])("%s looks up no customer for a shopper", async (tool, op) => {
    const { calls } = mockShopify({ [op]: () => ({ order: null }), ProbeCustomer: probe });
    const res = await server.call(tool, { order_id: "7" }, NOBODY);
    expect(res.data).toMatchObject({ code: "NOT_FOUND" });
    expect(res.text).not.toMatch(/Ana Silva/);
    expect(calls.map((c) => c.op)).not.toContain("ProbeCustomer");
  });
});
