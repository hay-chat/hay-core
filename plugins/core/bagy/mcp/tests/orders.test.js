import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { P, useEnv, makeOrder, orderRoutes } = require("./fixtures");
const { createFakeServer, mockFetch, verified, NOBODY } = require("./harness");
const { registerOrderTools } = require("../tools/orders");

let server;
beforeEach(() => {
  useEnv();
  server = createFakeServer();
  registerOrderTools(server);
});

describe("bagy_get_order", () => {
  it("opens the order by the number the customer sees, with a support summary", async () => {
    const { calls } = mockFetch(orderRoutes(makeOrder()));
    const res = await server.call("bagy_get_order", { order_number: "#1167" });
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
    const res = await server.call("bagy_get_order", { order_number: "Pedido 1167" });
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
    const res = await server.call("bagy_get_order", { order_number: "42" });
    expect(res.error.code).toBe("NOT_FOUND");
    expect(res.error.message).toMatch(/bagy_find_customer/);
  });

  it("rejects text that is not an order number without calling Bagy", async () => {
    const { calls } = mockFetch([]);
    const res = await server.call("bagy_get_order", { order_number: "my blue shoes" });
    expect(res.error.code).toBe("BAD_INPUT");
    expect(calls).toHaveLength(0);
  });

  it("requires a matching email or phone from an unverified shopper", async () => {
    mockFetch(orderRoutes(makeOrder()));
    const missing = await server.call("bagy_get_order", { order_number: "1167" }, NOBODY);
    expect(missing.error.code).toBe("PRECONDITION");
    expect(missing.error.details.reason).toBe("IDENTITY_REQUIRED");

    const wrong = await server.call(
      "bagy_get_order",
      { order_number: "1167", email: "someone@else.com" },
      NOBODY,
    );
    expect(wrong.error.details.reason).toBe("IDENTITY_MISMATCH");
    expect(wrong.text).not.toMatch(/danilo/i);

    const right = await server.call(
      "bagy_get_order",
      { order_number: "1167", phone: "(18) 99989-8989" },
      NOBODY,
    );
    expect(right.isError).toBe(false);
  });

  it("lets the verified customer open their own order", async () => {
    mockFetch(orderRoutes(makeOrder()));
    const res = await server.call(
      "bagy_get_order",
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
    ]);
    const res = await server.call("bagy_get_order", { order_number: "1167" });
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
    const res = await server.call("bagy_get_order", { order_number: "1167" });
    expect(res.error.code).toBe("RATE_LIMITED");
    expect(res.error.retryable).toBe(true);
  });
});

describe("bagy_get_order: tracking", () => {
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
    const res = await server.call("bagy_get_order", { order_number: "1167" });
    expect(res.data.shipping).toMatchObject({
      trackingCode: "QB123456789BR",
      trackingUrl: "https://rastreio.test/QB123456789BR",
      shippedOn: "2025-02-07",
      delivered: false,
    });
    expect(res.data.trackingSummary).toMatch(/QB123456789BR/);
    expect(res.data.supportSummary).toMatchObject({ isDispatched: true, isCancellable: false });
  });

  it("says when nothing has been dispatched yet", async () => {
    mockFetch(orderRoutes(makeOrder()));
    const res = await server.call("bagy_get_order", { order_number: "1167" });
    expect(res.data.shipping.trackingCode).toBeNull();
    expect(res.data.trackingSummary).toMatch(/no tracking code yet/);
  });

  it("reports delivery", async () => {
    mockFetch(orderRoutes(makeOrder({ delivered: "1", delivery_date: "2025-02-10" })));
    const res = await server.call("bagy_get_order", { order_number: "1167" });
    expect(res.data.trackingSummary).toMatch(/delivered on 2025-02-10/);
  });

  it("never returns the store's internal note", async () => {
    mockFetch(orderRoutes(makeOrder({ store_note: "cliente chato, não dar desconto" })));
    const res = await server.call("bagy_get_order", { order_number: "1167" });
    expect(res.text).not.toMatch(/chato|store_note/);
  });
});

describe("bagy_get_order: CPF", () => {
  it("never opens the order on a CPF alone", async () => {
    mockFetch(orderRoutes(makeOrder()));
    const res = await server.call(
      "bagy_get_order",
      { order_number: "1167", cpf: "004.747.800-40" },
      NOBODY,
    );
    expect(res.error).toMatchObject({ code: "PRECONDITION", details: { reason: "IDENTITY_REQUIRED" } });
    expect(res.text).not.toMatch(/Danilo|00474780040/);
  });

  it("checks a CPF in addition to the email", async () => {
    mockFetch(orderRoutes(makeOrder()));
    const both = await server.call(
      "bagy_get_order",
      { order_number: "1167", email: "danilo@example.com", cpf: "004.747.800-40" },
      NOBODY,
    );
    expect(both.isError).toBe(false);

    const wrong = await server.call(
      "bagy_get_order",
      { order_number: "1167", email: "danilo@example.com", cpf: "529.982.247-25" },
      NOBODY,
    );
    expect(wrong.error).toMatchObject({ code: "PRECONDITION", details: { reason: "IDENTITY_MISMATCH" } });
    expect(wrong.text).not.toMatch(/Danilo|00474780040/);
  });
});

const OWNER = verified({ email: "danilo@example.com" });

describe("bagy_cancel_order", () => {
  it("cancels an unpaid order of the verified customer that has not shipped", async () => {
    const writes = [];
    const { calls } = mockFetch(orderRoutes(makeOrder(), { writes }));
    const res = await server.call("bagy_cancel_order", { order_number: "1167" }, OWNER);
    expect(res.isError).toBe(false);
    expect(res.data).toMatchObject({ cancelled: true, orderNumber: "1167", moneyMoved: false });
    expect(res.data.summary).toMatch(/nothing needs refunding/);
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      `GET ${P}/orders/1167/complete`,
      `PUT ${P}/orders/cancel/1167`,
    ]);
    expect(writes.map((w) => w.kind)).toEqual(["cancel"]);
  });

  it("lets the store team cancel", async () => {
    const writes = [];
    mockFetch(orderRoutes(makeOrder(), { writes }));
    const res = await server.call("bagy_cancel_order", { order_number: "1167" });
    expect(res.data.cancelled).toBe(true);
    expect(writes).toHaveLength(1);
  });

  it("never cancels for an unverified caller, whatever they typed, and reads nothing", async () => {
    const { calls } = mockFetch(orderRoutes(makeOrder()));
    const res = await server.call(
      "bagy_cancel_order",
      { order_number: "1167", email: "danilo@example.com", cpf: "00474780040" },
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
      "bagy_cancel_order",
      { order_number: "1167" },
      verified({ email: "eve@example.com" }),
    );
    expect(res.error.code).toBe("PRECONDITION");
    expect(res.text).not.toMatch(/Danilo|danilo/);
    expect(writes).toEqual([]);
  });

  it("checks a CPF in addition, never instead", async () => {
    const writes = [];
    mockFetch(orderRoutes(makeOrder(), { writes }));
    const res = await server.call(
      "bagy_cancel_order",
      { order_number: "1167", cpf: "529.982.247-25" },
      OWNER,
    );
    expect(res.error.details.reason).toBe("IDENTITY_MISMATCH");
    expect(writes).toEqual([]);
  });

  it("refuses once the order has a tracking code, without writing", async () => {
    const writes = [];
    mockFetch(orderRoutes(makeOrder({ sending_code: "QB1BR" }), { writes }));
    const res = await server.call("bagy_cancel_order", { order_number: "1167" }, OWNER);
    expect(res.error.code).toBe("PRECONDITION");
    expect(res.error.message).toMatch(/tracking code QB1BR/);
    expect(writes).toEqual([]);
  });

  it("refuses an already cancelled order", async () => {
    const writes = [];
    mockFetch(
      orderRoutes(makeOrder({ OrderStatus: { status: "CANCELADO", type: "closed" } }), { writes }),
    );
    const res = await server.call("bagy_cancel_order", { order_number: "1167" }, OWNER);
    expect(res.error.message).toMatch(/already cancelled/);
    expect(writes).toEqual([]);
  });

  it("refuses a closed order", async () => {
    const writes = [];
    mockFetch(
      orderRoutes(makeOrder({ OrderStatus: { status: "FINALIZADO", type: "closed" } }), { writes }),
    );
    const res = await server.call("bagy_cancel_order", { order_number: "1167" }, OWNER);
    expect(res.error.message).toMatch(/closed/);
    expect(writes).toEqual([]);
  });

  it("needs confirm_paid_cancellation for a paid order and never claims a refund", async () => {
    const writes = [];
    const paid = makeOrder({ has_payment: "1", payment_date: "2025-02-06" });
    mockFetch(orderRoutes(paid, { writes }));
    const refused = await server.call("bagy_cancel_order", { order_number: "1167" }, OWNER);
    expect(refused.error.code).toBe("PRECONDITION");
    expect(writes).toEqual([]);

    const done = await server.call(
      "bagy_cancel_order",
      { order_number: "1167", confirm_paid_cancellation: true },
      OWNER,
    );
    expect(done.data.summary).toMatch(/do not tell the customer the money is back/);
    expect(done.data.next).toMatch(/team/);
    expect(writes).toHaveLength(1);
  });

  it("returns NOT_FOUND for an unknown order, without writing", async () => {
    const { calls } = mockFetch([]);
    const res = await server.call("bagy_cancel_order", { order_number: "42" }, OWNER);
    expect(res.error.code).toBe("NOT_FOUND");
    expect(calls.filter((c) => c.method === "PUT")).toHaveLength(0);
  });

  it("reports OUTCOME_UNKNOWN when Bagy fails on the cancel, without retrying", async () => {
    const { calls } = mockFetch([
      { method: "GET", path: `${P}/orders/1167/complete`, reply: () => ({ Order: makeOrder() }) },
      { method: "PUT", path: `${P}/orders/cancel/1167`, reply: () => ({ status: 502, body: {} }) },
    ]);
    const res = await server.call("bagy_cancel_order", { order_number: "1167" }, OWNER);
    expect(res.error.code).toBe("OUTCOME_UNKNOWN");
    expect(calls.filter((c) => c.method === "PUT")).toHaveLength(1);
  });

  it("maps a rejected access key to AUTH_FAILED", async () => {
    mockFetch([
      { method: "GET", path: `${P}/orders/1167/complete`, reply: () => ({ Order: makeOrder() }) },
      { method: "PUT", path: `${P}/orders/cancel/1167`, reply: () => ({ status: 401, body: {} }) },
    ]);
    const res = await server.call("bagy_cancel_order", { order_number: "1167" }, OWNER);
    expect(res.error.code).toBe("AUTH_FAILED");
  });
});
