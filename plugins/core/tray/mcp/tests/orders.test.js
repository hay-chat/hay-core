import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { P, useEnv, makeOrder, orderRoutes } = require("./fixtures");
const { createFakeServer, mockFetch, verified, NOBODY } = require("./harness");
const { registerOrderTools } = require("../tools/orders");

const OWNER = verified({ email: "danilo@example.com" });

let server;
beforeEach(() => {
  useEnv();
  server = createFakeServer();
  registerOrderTools(server);
});

const STATUSES = {
  method: "GET",
  path: `${P}/orders/statuses`,
  reply: () => ({
    paging: { total: 4 },
    OrderStatuses: [
      { OrderStatus: { id: "1", status: "A ENVIAR" } },
      { OrderStatus: { id: "2", status: "AGUARDANDO PAGAMENTO" } },
      { OrderStatus: { id: "3", status: "ENVIADO" } },
      { OrderStatus: { id: "9", status: "CANCELADO" } },
    ],
  }),
};

describe("tray_get_order", () => {
  it("opens the order by the number the customer sees, with a support summary", async () => {
    const { calls } = mockFetch(orderRoutes(makeOrder()));
    const res = await server.call("tray_get_order", { order_number: "#1167" });
    expect(res.isError).toBe(false);
    expect(calls[0].path).toBe(`${P}/orders/1167/complete`);
    expect(calls[0].query.get("access_token")).toBe("token-1");
    expect(res.data).toMatchObject({
      orderNumber: "1167",
      status: "A ENVIAR",
      totals: { total: 915.39, shipping: 15.39, currency: "BRL" },
      payment: { method: "Pix", paid: false, paymentUrl: expect.stringContaining("pagamento") },
      shipping: { carrier: "PAC", trackingCode: null, address: { city: "Araçatuba" } },
      supportSummary: { isCancellable: true, isPaid: false, awaitingPayment: true },
    });
    expect(res.data.items[0]).toMatchObject({ name: "tenis azul", quantity: 1, price: 900 });
  });

  it("accepts 'pedido 1167'", async () => {
    mockFetch(orderRoutes(makeOrder()));
    const res = await server.call("tray_get_order", { order_number: "Pedido 1167" });
    expect(res.data.orderNumber).toBe("1167");
  });

  it("returns NOT_FOUND with a next step for an unknown number", async () => {
    mockFetch([
      {
        method: "GET",
        path: `${P}/orders/42/complete`,
        reply: () => ({
          status: 404,
          body: { code: 404, name: "Not Found", causes: ["No records"] },
        }),
      },
    ]);
    const res = await server.call("tray_get_order", { order_number: "42" });
    expect(res.error.code).toBe("NOT_FOUND");
    expect(res.error.message).toMatch(/tray_find_customer/);
  });

  it("rejects text that is not an order number without calling Tray", async () => {
    const { calls } = mockFetch([]);
    const res = await server.call("tray_get_order", { order_number: "my blue shoes" });
    expect(res.error.code).toBe("BAD_INPUT");
    expect(calls).toHaveLength(0);
  });

  it("requires a matching email or phone from an unverified shopper", async () => {
    mockFetch(orderRoutes(makeOrder()));
    const missing = await server.call("tray_get_order", { order_number: "1167" }, NOBODY);
    expect(missing.error.code).toBe("PRECONDITION");
    expect(missing.error.details.reason).toBe("IDENTITY_REQUIRED");

    const wrong = await server.call(
      "tray_get_order",
      { order_number: "1167", email: "someone@else.com" },
      NOBODY,
    );
    expect(wrong.error.details.reason).toBe("IDENTITY_MISMATCH");
    expect(wrong.text).not.toMatch(/danilo/i);

    const right = await server.call(
      "tray_get_order",
      { order_number: "1167", phone: "(18) 99989-8989" },
      NOBODY,
    );
    expect(right.isError).toBe(false);
  });

  it("lets the verified customer open their own order", async () => {
    mockFetch(orderRoutes(makeOrder()));
    const res = await server.call(
      "tray_get_order",
      { order_number: "1167" },
      verified({ email: "DANILO@example.com" }),
    );
    expect(res.isError).toBe(false);
  });

  it("maps an expired token that cannot be renewed to AUTH_FAILED", async () => {
    mockFetch([
      {
        method: "GET",
        path: `${P}/orders/1167/complete`,
        reply: () => ({ status: 401, body: { code: 401, name: "Invalid or expired token" } }),
      },
      { method: "GET", path: `${P}/auth`, reply: () => ({ status: 401, body: { code: 1000 } }) },
    ]);
    const res = await server.call("tray_get_order", { order_number: "1167" });
    expect(res.error.code).toBe("AUTH_FAILED");
    expect(res.error.message).toMatch(/reconnect/i);
  });

  it("maps a persistent 429 to RATE_LIMITED", async () => {
    mockFetch([
      {
        method: "GET",
        path: `${P}/orders/1167/complete`,
        reply: () => ({ status: 429, body: { code: 429 }, headers: { "Retry-After": "0.01" } }),
      },
    ]);
    const res = await server.call("tray_get_order", { order_number: "1167" });
    expect(res.error.code).toBe("RATE_LIMITED");
    expect(res.error.retryable).toBe(true);
  });
});

describe("tray_get_order_tracking", () => {
  it("returns the tracking code, link and a relayable summary", async () => {
    mockFetch(
      orderRoutes(
        makeOrder({
          sending_code: "QB123456789BR",
          tracking_url: "https://rastreio.test/QB123456789BR",
          shipment_date: "2025-02-07",
          status: "ENVIADO",
          OrderStatus: { status: "ENVIADO" },
        }),
      ),
    );
    const res = await server.call("tray_get_order_tracking", { order_number: "1167" });
    expect(res.data).toMatchObject({
      trackingCode: "QB123456789BR",
      trackingUrl: "https://rastreio.test/QB123456789BR",
      shippedOn: "2025-02-07",
      delivered: false,
    });
    expect(res.data.summary).toMatch(/QB123456789BR/);
    expect(res.data).not.toHaveProperty("customer");
  });

  it("says when nothing has been dispatched yet", async () => {
    mockFetch(orderRoutes(makeOrder()));
    const res = await server.call("tray_get_order_tracking", { order_number: "1167" });
    expect(res.data.trackingCode).toBeNull();
    expect(res.data.summary).toMatch(/no tracking code yet/);
  });

  it("reports delivery", async () => {
    mockFetch(orderRoutes(makeOrder({ delivered: "1", delivery_date: "2025-02-10" })));
    const res = await server.call("tray_get_order_tracking", { order_number: "1167" });
    expect(res.data.summary).toMatch(/delivered on 2025-02-10/);
  });

  it("is gated like tray_get_order: sequential numbers cannot be walked", async () => {
    const shipped = makeOrder({ sending_code: "QB123456789BR", shipment_date: "2025-02-07" });
    mockFetch(orderRoutes(shipped));
    const none = await server.call("tray_get_order_tracking", { order_number: "1167" }, NOBODY);
    expect(none.error).toMatchObject({ code: "PRECONDITION", details: { reason: "IDENTITY_REQUIRED" } });
    expect(none.text).not.toMatch(/QB123456789BR/);

    const wrong = await server.call(
      "tray_get_order_tracking",
      { order_number: "1167", email: "eve@example.com" },
      NOBODY,
    );
    expect(wrong.error.details.reason).toBe("IDENTITY_MISMATCH");

    const own = await server.call(
      "tray_get_order_tracking",
      { order_number: "1167", email: "danilo@example.com" },
      NOBODY,
    );
    expect(own.data.trackingCode).toBe("QB123456789BR");
  });
});

describe("tray_cancel_order", () => {
  it("cancels an unpaid order that has not shipped and notes why", async () => {
    const writes = [];
    mockFetch(orderRoutes(makeOrder(), { writes }));
    const res = await server.call("tray_cancel_order", {
      order_number: "1167",
      reason: "changed my mind",
    });
    expect(res.isError).toBe(false);
    expect(res.data).toMatchObject({ cancelled: true, orderNumber: "1167" });
    expect(writes.map((w) => w.kind)).toEqual(["cancel", "update"]);
    expect(writes[1].body.Order.store_note).toMatch(
      /Cancelled at the customer's request: changed my mind/,
    );
  });

  it("refuses once the order has a tracking code, without writing", async () => {
    const writes = [];
    mockFetch(orderRoutes(makeOrder({ sending_code: "QB1BR" }), { writes }));
    const res = await server.call("tray_cancel_order", { order_number: "1167" });
    expect(res.error.code).toBe("PRECONDITION");
    expect(res.error.message).toMatch(/tracking code QB1BR/);
    expect(writes).toEqual([]);
  });

  it("refuses an already cancelled order", async () => {
    const writes = [];
    mockFetch(
      orderRoutes(makeOrder({ OrderStatus: { status: "CANCELADO", type: "closed" } }), { writes }),
    );
    const res = await server.call("tray_cancel_order", { order_number: "1167" });
    expect(res.error.message).toMatch(/already cancelled/);
    expect(writes).toEqual([]);
  });

  it("needs confirm_paid_cancellation for a paid order and never claims a refund", async () => {
    const writes = [];
    const paid = makeOrder({ has_payment: "1", payment_date: "2025-02-06" });
    mockFetch(orderRoutes(paid, { writes }));
    const refused = await server.call("tray_cancel_order", { order_number: "1167" });
    expect(refused.error.code).toBe("PRECONDITION");
    expect(writes).toEqual([]);

    const done = await server.call("tray_cancel_order", {
      order_number: "1167",
      confirm_paid_cancellation: true,
    });
    expect(done.data.summary).toMatch(/do not tell the customer the money is back/);
    expect(done.data.next).toMatch(/team/);
  });

  it("cancels for the verified customer who owns the order", async () => {
    const writes = [];
    mockFetch(orderRoutes(makeOrder(), { writes }));
    const res = await server.call("tray_cancel_order", { order_number: "1167" }, OWNER);
    expect(res.data.cancelled).toBe(true);
    expect(writes.map((w) => w.kind)).toEqual(["cancel", "update"]);
  });

  it("never cancels for an unverified caller, whatever they typed, and reads nothing", async () => {
    const { calls } = mockFetch(orderRoutes(makeOrder()));
    // The email on the order: proof enough to read it, never to change it.
    const res = await server.call(
      "tray_cancel_order",
      { order_number: "1167", email: "danilo@example.com", phone: "(18) 99989-8989" },
      NOBODY,
    );
    expect(res.error).toMatchObject({
      code: "PRECONDITION",
      details: { reason: "VERIFICATION_REQUIRED" },
    });
    expect(calls).toHaveLength(0);
  });

  it("refuses a verified customer who does not own the order, without writing", async () => {
    const writes = [];
    mockFetch(orderRoutes(makeOrder(), { writes }));
    const res = await server.call(
      "tray_cancel_order",
      { order_number: "1167" },
      verified({ email: "eve@example.com" }),
    );
    expect(res.error.code).toBe("PRECONDITION");
    expect(res.text).not.toMatch(/danilo/i);
    expect(writes).toEqual([]);
  });

  it("reports OUTCOME_UNKNOWN when Tray fails on the cancel", async () => {
    mockFetch([
      { method: "GET", path: `${P}/orders/1167/complete`, reply: () => ({ Order: makeOrder() }) },
      { method: "PUT", path: `${P}/orders/cancel/1167`, reply: () => ({ status: 502, body: {} }) },
    ]);
    const res = await server.call("tray_cancel_order", { order_number: "1167" });
    expect(res.error.code).toBe("OUTCOME_UNKNOWN");
  });
});

describe("tray_update_order_status", () => {
  it("is staff only: a shopper, even verified and owning the order, cannot change it", async () => {
    const writes = [];
    mockFetch([...orderRoutes(makeOrder(), { writes }), STATUSES]);
    for (const caller of [NOBODY, verified({ email: "danilo@example.com" })]) {
      const res = await server.call(
        "tray_update_order_status",
        { order_number: "1167", status: "enviado", email: "danilo@example.com" },
        caller,
      );
      expect(res.error.code).toBe("PRECONDITION");
      expect(res.error.message).toMatch(/Only the store's team/);
    }
    expect(writes).toEqual([]);
  });

  it("resolves the status name leniently and writes status_id", async () => {
    const writes = [];
    mockFetch([...orderRoutes(makeOrder(), { writes }), STATUSES]);
    const res = await server.call("tray_update_order_status", {
      order_number: "1167",
      status: "aguardando pagamento",
    });
    expect(res.isError).toBe(false);
    expect(res.data).toMatchObject({ updated: true, status: "AGUARDANDO PAGAMENTO" });
    expect(writes[0].body).toEqual({ Order: { status_id: "2" } });
    expect(writes[1].body.Order.store_note).toMatch(/Status changed from "A ENVIAR"/);
  });

  it("lists the store's statuses when the name matches none", async () => {
    const writes = [];
    mockFetch([...orderRoutes(makeOrder(), { writes }), STATUSES]);
    const res = await server.call("tray_update_order_status", {
      order_number: "1167",
      status: "em separação",
    });
    expect(res.error.code).toBe("BAD_INPUT");
    expect(res.error.details.statuses).toContain("ENVIADO");
    expect(writes).toEqual([]);
  });

  it("sends cancellation to tray_cancel_order", async () => {
    const writes = [];
    mockFetch([...orderRoutes(makeOrder(), { writes }), STATUSES]);
    const res = await server.call("tray_update_order_status", {
      order_number: "1167",
      status: "cancelado",
    });
    expect(res.error.message).toMatch(/tray_cancel_order/);
    expect(writes).toEqual([]);
  });

  it("does nothing when the order already has that status", async () => {
    const writes = [];
    mockFetch([...orderRoutes(makeOrder(), { writes }), STATUSES]);
    const res = await server.call("tray_update_order_status", {
      order_number: "1167",
      status: "A Enviar",
    });
    expect(res.data.updated).toBe(false);
    expect(writes).toEqual([]);
  });
});

describe("tray_add_order_note", () => {
  it("appends to the existing store note", async () => {
    const writes = [];
    mockFetch(orderRoutes(makeOrder({ store_note: "Pedido em 1 vez via Pix" }), { writes }));
    const res = await server.call("tray_add_order_note", {
      order_number: "1167",
      note: "Customer asked to deliver after 18h",
    });
    expect(res.data.added).toBe(true);
    const note = writes[0].body.Order.store_note;
    expect(note.startsWith("Pedido em 1 vez via Pix\n[Hay.chat ")).toBe(true);
    expect(note).toMatch(/deliver after 18h$/);
  });

  it("adds a note for the verified customer who owns the order", async () => {
    const writes = [];
    mockFetch(orderRoutes(makeOrder(), { writes }));
    const res = await server.call(
      "tray_add_order_note",
      { order_number: "1167", note: "Please deliver after 18h" },
      OWNER,
    );
    expect(res.data.added).toBe(true);
    expect(writes).toHaveLength(1);
  });

  it("never writes a note for an unverified caller, whatever they typed, and reads nothing", async () => {
    const { calls } = mockFetch(orderRoutes(makeOrder()));
    const res = await server.call(
      "tray_add_order_note",
      { order_number: "1167", note: "Change the address", email: "danilo@example.com" },
      NOBODY,
    );
    expect(res.error).toMatchObject({
      code: "PRECONDITION",
      details: { reason: "VERIFICATION_REQUIRED" },
    });
    expect(calls).toHaveLength(0);
  });

  it("refuses a verified customer who does not own the order, without writing", async () => {
    const writes = [];
    mockFetch(orderRoutes(makeOrder(), { writes }));
    const res = await server.call(
      "tray_add_order_note",
      { order_number: "1167", note: "hi" },
      verified({ email: "eve@example.com" }),
    );
    expect(res.error.code).toBe("PRECONDITION");
    expect(res.text).not.toMatch(/danilo/i);
    expect(writes).toEqual([]);
  });

  it("refuses an empty note without calling Tray", async () => {
    const { calls } = mockFetch([]);
    const res = await server.call("tray_add_order_note", { order_number: "1167", note: "  " });
    expect(res.error.code).toBe("BAD_INPUT");
    expect(calls).toHaveLength(0);
  });
});
