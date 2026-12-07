/**
 * intelipost_track_shipment: lookups by tracking code and by order number,
 * the identity gate on order numbers, and what is never returned.
 */
import { createRequire } from "node:module";
import { describe, it, expect, beforeEach } from "vitest";

const require = createRequire(import.meta.url);
const {
  createFakeServer,
  mockFetch,
  verified,
  STAFF,
  NOBODY,
  okBody,
  errorBody,
} = require("./harness");
const { order, volume, event } = require("./fixtures");
const { registerShippingTools } = require("../tools/shipping");

const TOOL = "intelipost_track_shipment";
const BASE = "/api/v1";
const PRIVATE = [
  "Amancio",
  "04012-080",
  "97586646112",
  "maria@example.com",
  "1112345678",
  "11987654321",
  "Rua Secreta",
  "Silva",
  "warehouse@store.example",
  "internal note",
  "01234567890123455789012345678901234567891234",
];

function expectNoPrivateData(text) {
  for (const value of PRIVATE) expect(text).not.toContain(value);
}

let server;
beforeEach(() => {
  process.env.INTELIPOST_API_KEY = "key-1";
  delete process.env.STALE_TRACKING_DOMESTIC_DAYS;
  server = createFakeServer();
  registerShippingTools(server);
});

describe("by tracking code", () => {
  it("returns status, events, estimate and carrier with the api-key header", async () => {
    const { calls } = mockFetch([
      {
        path: `${BASE}/shipment_order/tracking_code/PZ562304306BR`,
        reply: () => okBody([order()]),
      },
    ]);
    const res = await server.call(TOOL, { tracking_code: " pz 562304306br " }, NOBODY);
    expect(res.isError).toBe(false);
    expect(calls).toHaveLength(1);
    expect(calls[0].init.headers["api-key"]).toBe("key-1");
    const [shipment] = res.data.shipments;
    expect(shipment.carrier).toBe("Correios");
    expect(shipment.service).toBe("Correios PAC");
    expect(shipment.estimatedDelivery).toBe("2030-09-12");
    expect(shipment.trackingUrl).toContain("ondeestameupedido");
    const [parcel] = shipment.parcels;
    expect(parcel).toMatchObject({
      trackingCode: "PZ562304306BR",
      stage: "in_transit",
      status: "Em trânsito",
      eventCount: 3,
    });
    expect(parcel.lastEvent).toMatchObject({
      description: "Objeto em trânsito - por favor aguarde",
      place: "Cajamar/SP",
    });
    expect(parcel.events.map((e) => e.stage)).toEqual(["in_transit", "in_transit", "preparing"]);
    expect(parcel.tracking.isStale).toBe(false);
    expect(res.data.summary).toContain("The parcel is on its way");
    expect(res.data.summary).toContain("expected by 2030-09-12");
  });

  it("gives an unverified caller no order numbers, destination or recipient data", async () => {
    mockFetch([
      {
        path: `${BASE}/shipment_order/tracking_code/PZ562304306BR`,
        reply: () => okBody([order()]),
      },
    ]);
    const res = await server.call(TOOL, { tracking_code: "PZ562304306BR" }, NOBODY);
    const [shipment] = res.data.shipments;
    expect(shipment.orderNumber).toBeUndefined();
    expect(shipment.destination).toBeUndefined();
    expect(res.text).not.toContain("156151");
    expectNoPrivateData(res.text);
  });

  it("adds order numbers and destination city for the order's verified customer", async () => {
    mockFetch([
      {
        path: `${BASE}/shipment_order/tracking_code/PZ562304306BR`,
        reply: () => okBody([order()]),
      },
    ]);
    const res = await server.call(
      TOOL,
      { tracking_code: "PZ562304306BR" },
      verified({ email: "MARIA@example.com" }),
    );
    const [shipment] = res.data.shipments;
    expect(shipment.orderNumber).toBe("156151");
    expect(shipment.salesOrderNumber).toBe("PEDIDO-VENDA-001");
    expect(shipment.destination).toBe("São Paulo/SP");
    expectNoPrivateData(res.text);
  });

  it("shows only the parcel carrying the code when an order has several", async () => {
    mockFetch([
      {
        path: `${BASE}/shipment_order/tracking_code/BB222222222BR`,
        reply: () =>
          okBody([
            order({
              shipment_order_volume_array: [
                volume({
                  tracking_code: "AA111111111BR",
                  logistic_provider_tracking_code: "AA111111111BR",
                }),
                volume({
                  tracking_code: "BB222222222BR",
                  logistic_provider_tracking_code: "BB222222222BR",
                  shipment_order_volume_state: "DELIVERED",
                  shipment_order_volume_state_localized: "Entregue",
                  delivered: true,
                  delivered_late: true,
                  delivered_date: "2030-09-11T15:00:00.000-03:00",
                }),
              ],
            }),
          ]),
      },
    ]);
    const res = await server.call(TOOL, { tracking_code: "bb222222222br" }, STAFF);
    expect(res.error).toBeNull();
    const { parcels } = res.data.shipments[0];
    expect(parcels).toHaveLength(1);
    expect(parcels[0]).toMatchObject({
      trackingCode: "BB222222222BR",
      stage: "delivered",
      deliveredLate: true,
    });
    expect(parcels[0].tracking).toBeUndefined();
    expect(res.data.summary).toContain("delivered on 2030-09-11");
  });

  it("flags a shipped parcel with no movement past the threshold as stale", async () => {
    process.env.STALE_TRACKING_DOMESTIC_DAYS = "3";
    mockFetch([
      {
        path: `${BASE}/shipment_order/tracking_code/PZ562304306BR`,
        reply: () =>
          okBody([
            order({
              shipment_order_volume_array: [
                volume({
                  shipped_date_iso: "2020-01-01T10:00:00.000-03:00",
                  shipment_order_volume_state_history_array: [
                    event("IN_TRANSIT", "Em trânsito", "2020-01-02T10:00:00.000-03:00"),
                  ],
                }),
              ],
            }),
          ]),
      },
    ]);
    const res = await server.call(TOOL, { tracking_code: "PZ562304306BR" });
    const { tracking } = res.data.shipments[0].parcels[0];
    expect(tracking).toMatchObject({
      isStale: true,
      thresholdDays: 3,
      staleReason: "NO_CARRIER_UPDATE",
    });
    expect(res.data.shipments[0].tracking.isStale).toBe(true);
    expect(res.data.summary).toContain("looks stuck");
  });

  it("maps every documented macro state and keeps unknown ones as unknown", async () => {
    const { STAGES, stageOf } = require("../lib/shipments");
    for (const state of Object.keys(STAGES)) expect(stageOf(state).stage).not.toBe("unknown");
    expect(stageOf("CLARIFY_ADDRESS").stage).toBe("action_required");
    expect(stageOf("TO_BE_DELIVERED").stage).toBe("out_for_delivery");
    expect(stageOf("SOMETHING_NEW").stage).toBe("unknown");
  });

  it("answers NOT_FOUND for an unknown code (404, 'not found' error or empty content)", async () => {
    for (const reply of [
      () => ({ status: 404, body: errorBody("Not found", "error.404") }),
      () => ({ status: 400, body: errorBody("Pedido não encontrado", "shipment_order.not.found") }),
      () => okBody([]),
    ]) {
      mockFetch([{ path: /tracking_code/, reply }]);
      const res = await server.call(TOOL, { tracking_code: "ZZ000000000BR" }, NOBODY);
      expect(res.error.code).toBe("NOT_FOUND");
      expect(res.error.message).toMatch(/Do not tell the customer the parcel is lost/);
    }
  });

  it("refuses a code that cannot be one without calling Intelipost", async () => {
    const { calls } = mockFetch([]);
    const res = await server.call(TOOL, { tracking_code: "a!" }, NOBODY);
    expect(res.error.code).toBe("BAD_INPUT");
    expect(calls).toHaveLength(0);
  });
});

describe("by order number", () => {
  const orderRoute = (body = okBody(order())) => ({
    path: `${BASE}/shipment_order/156151`,
    reply: () => body,
  });

  it("asks an unverified caller for the email or phone before any request", async () => {
    const { calls } = mockFetch([orderRoute()]);
    const res = await server.call(TOOL, { order_number: "#156151" }, NOBODY);
    expect(res.error.code).toBe("PRECONDITION");
    expect(res.error.details.reason).toBe("IDENTITY_REQUIRED");
    expect(calls).toHaveLength(0);
  });

  it("shows the order to an unverified caller who gives the recipient's email or phone", async () => {
    mockFetch([orderRoute()]);
    const byEmail = await server.call(
      TOOL,
      { order_number: "Pedido nº 156151", email: " Maria@Example.com " },
      NOBODY,
    );
    expect(byEmail.data.shipments[0].orderNumber).toBe("156151");
    expectNoPrivateData(byEmail.text);
    const byPhone = await server.call(
      TOOL,
      { order_number: "156151", phone: "+55 (11) 98765-4321" },
      NOBODY,
    );
    expect(byPhone.error).toBeNull();
  });

  it("gives the same answer for a wrong email as for an order that does not exist", async () => {
    mockFetch([orderRoute()]);
    const wrong = await server.call(TOOL, { order_number: "156151", email: "x@y.com" }, NOBODY);
    mockFetch([]);
    const missing = await server.call(TOOL, { order_number: "999", email: "x@y.com" }, NOBODY);
    expect(wrong.error.code).toBe("NOT_FOUND");
    expect(missing.error).toEqual(wrong.error);
    expect(wrong.text).not.toContain("maria");
  });

  it("shows the verified customer their own order and refuses someone else's", async () => {
    mockFetch([orderRoute()]);
    const own = await server.call(
      TOOL,
      { order_number: "156151" },
      verified({ phone: "11 98765-4321" }),
    );
    expect(own.data.shipments[0].destination).toBe("São Paulo/SP");
    const other = await server.call(
      TOOL,
      { order_number: "156151" },
      verified({ email: "joao@example.com" }),
    );
    expect(other.error.code).toBe("NOT_FOUND");
    expect(other.error.message).toMatch(/Do not say whether the order exists/);
  });

  it("falls back to the sales order number and lists each shipment order", async () => {
    const { calls } = mockFetch([
      {
        path: `${BASE}/shipment_order/sales_order_number/PEDIDO-VENDA-001`,
        reply: () =>
          okBody({
            sales_order_number: "PEDIDO-VENDA-001",
            shipment_orders: [
              order({ order_number: "A1", created_iso: "2030-09-01T00:00:00.000-03:00" }),
              order({ order_number: "A2", created_iso: "2030-09-02T00:00:00.000-03:00" }),
            ],
          }),
      },
    ]);
    const res = await server.call(TOOL, { order_number: "PEDIDO-VENDA-001" }, STAFF);
    expect(calls.map((c) => c.path)).toEqual([
      `${BASE}/shipment_order/PEDIDO-VENDA-001`,
      `${BASE}/shipment_order/sales_order_number/PEDIDO-VENDA-001`,
    ]);
    expect(res.data.shipments.map((s) => s.orderNumber)).toEqual(["A2", "A1"]);
    expect(res.data.summary).toContain("Order A2 via Correios Correios PAC");
  });

  it("reads the recipient separately when the order came without one", async () => {
    const { calls } = mockFetch([
      orderRoute(okBody(order({ end_customer: undefined }))),
      {
        path: `${BASE}/shipment_order/end_customer/156151`,
        reply: () => okBody({ email: "maria@example.com", cellphone: "11987654321" }),
      },
    ]);
    const res = await server.call(
      TOOL,
      { order_number: "156151" },
      verified({ email: "maria@example.com" }),
    );
    expect(res.error).toBeNull();
    expect(calls.map((c) => c.path)).toContain(`${BASE}/shipment_order/end_customer/156151`);
  });

  it("tells staff plainly when no shipment exists", async () => {
    mockFetch([]);
    const res = await server.call(TOOL, { order_number: "999" }, STAFF);
    expect(res.error.code).toBe("NOT_FOUND");
    expect(res.error.message).toMatch(/not have been sent to Intelipost yet/);
  });

  it("needs a tracking code or an order number", async () => {
    const res = await server.call(TOOL, {}, STAFF);
    expect(res.error.code).toBe("BAD_INPUT");
  });
});

describe("normalizeOrderNumber", () => {
  it("strips what customers type around the number, keeping hyphenated numbers", () => {
    const { normalizeOrderNumber } = require("../lib/shipments");
    expect(normalizeOrderNumber("#156151")).toBe("156151");
    expect(normalizeOrderNumber("pedido #156151")).toBe("156151");
    expect(normalizeOrderNumber("Pedido nº 156151")).toBe("156151");
    expect(normalizeOrderNumber("PEDIDO-VENDA-001")).toBe("PEDIDO-VENDA-001");
    expect(() => normalizeOrderNumber("??")).toThrow(/order number/);
  });
});
