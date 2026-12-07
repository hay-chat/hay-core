import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const {
  BASE,
  ts,
  makeOrder,
  orderRoutes,
  cardTransaction,
  pixTransaction,
  billetTransaction,
} = require("./fixtures");
const { createFakeServer, mockFetch, verified, NOBODY } = require("./harness");
const { registerOrderTools } = require("../tools/orders");
const { dispatchState, paymentInfo, summarizeOrder } = require("../lib/orders");

let server;
beforeEach(() => {
  server = createFakeServer();
  registerOrderTools(server);
});

const writes = (calls) => calls.filter((c) => c.method !== "GET");

describe("yampi_get_order", () => {
  it("finds an order by the exact number the customer sees", async () => {
    const order = makeOrder();
    const { calls } = mockFetch(orderRoutes(order));
    const res = await server.call("yampi_get_order", { order_number: "#1042" });
    expect(res.isError).toBe(false);
    expect(calls[0].query.get("number")).toBe("1042");
    expect(calls[0].query.get("skipCache")).toBe("true");
    expect(res.data).toMatchObject({ id: 900, number: 1042, status: "waiting_payment" });
  });

  it("returns a projection with Pix payment, items, address and supportSummary, without tokens", async () => {
    mockFetch(orderRoutes(makeOrder()));
    const { data, text } = await server.call("yampi_get_order", { order_id: "900" });
    expect(data.payment).toMatchObject({
      method: "pix",
      isPaid: false,
      awaitingPayment: true,
      pix: { state: "awaiting_payment", code: "00020126PIXCODE" },
    });
    expect(data.items[0]).toMatchObject({ sku: "CAM-AZ-M", name: "Camiseta Azul M", quantity: 1 });
    expect(data.totals.total).toEqual({ amount: "199.90", currency: "BRL" });
    expect(data.shippingAddress).toMatchObject({
      city: "São Paulo",
      uf: "SP",
      zipcode: "01404000",
    });
    expect(data.supportSummary).toMatchObject({
      isCancellable: true,
      addressChangeable: true,
      isPaid: false,
      cardRefundable: false,
    });
    expect(text).not.toMatch(/customer-secret-token/);
    expect(text).not.toMatch(/12345678909/);
  });

  it("reports a paid card order as refundable by card", async () => {
    mockFetch(orderRoutes(makeOrder({ status: "paid", transactions: [cardTransaction()] })));
    const { data } = await server.call("yampi_get_order", { order_id: "900" });
    expect(data.payment).toMatchObject({ method: "credit_card", isPaid: true });
    expect(data.payment.card).toMatchObject({ installments: 3 });
    expect(data.supportSummary).toMatchObject({ cardRefundable: true, moneyInPlay: true });
  });

  it("explains that a paid Pix order is refunded by the merchant", async () => {
    mockFetch(
      orderRoutes(
        makeOrder({
          status: "paid",
          transactions: [pixTransaction({ status: "paid", captured: true })],
        }),
      ),
    );
    const { data } = await server.call("yampi_get_order", { order_id: "900" });
    expect(data.supportSummary.cardRefundable).toBe(false);
    expect(data.supportSummary.refundNote).toMatch(/cannot be refunded through the Yampi API/);
  });

  it("refuses a number with no exact match", async () => {
    mockFetch(orderRoutes(makeOrder()));
    const res = await server.call("yampi_get_order", { order_number: "104" });
    expect(res.error.code).toBe("NOT_FOUND");
    expect(res.text).toMatch(/No order with number #104/);
  });

  it("routes a marketplace order reference to the marketplace", async () => {
    const { calls } = mockFetch(orderRoutes(makeOrder()));
    const res = await server.call("yampi_get_order", { order_number: "701-1234567-1234567" });
    expect(res.error.code).toBe("NOT_FOUND");
    expect(res.error.details).toMatchObject({ marketplace: "amazon" });
    expect(calls).toHaveLength(0);
  });

  it("maps an unknown id (404) to NOT_FOUND with a next step", async () => {
    mockFetch([
      {
        method: "GET",
        path: `${BASE}/orders/5`,
        reply: () => ({ status: 404, body: { message: "Resource not found." } }),
      },
    ]);
    const res = await server.call("yampi_get_order", { order_id: "5" });
    expect(res.error.code).toBe("NOT_FOUND");
    expect(res.text).toMatch(/yampi_list_customer_orders/);
  });

  it("maps rejected credentials to AUTH_FAILED", async () => {
    mockFetch([
      { method: "GET", path: `${BASE}/orders/900`, reply: () => ({ status: 401, body: {} }) },
    ]);
    const res = await server.call("yampi_get_order", { order_id: "900" });
    expect(res.error.code).toBe("AUTH_FAILED");
  });

  it("maps throttling to a retryable RATE_LIMITED", async () => {
    mockFetch([
      { method: "GET", path: `${BASE}/orders/900`, reply: () => ({ status: 429, body: {} }) },
    ]);
    const res = await server.call("yampi_get_order", { order_id: "900" });
    expect(res.error).toMatchObject({ code: "RATE_LIMITED", retryable: true });
  });
});

describe("order access", () => {
  it("asks an unverified shopper for the order's email or phone first", async () => {
    mockFetch(orderRoutes(makeOrder()));
    const res = await server.call("yampi_get_order", { order_number: "1042" }, NOBODY);
    expect(res.error.code).toBe("PRECONDITION");
    expect(res.error.details).toMatchObject({ reason: "IDENTITY_REQUIRED" });
  });

  it("opens the order when the email the shopper gave matches", async () => {
    mockFetch(orderRoutes(makeOrder()));
    const res = await server.call(
      "yampi_get_order",
      { order_number: "1042", email: " ANA@example.com " },
      NOBODY,
    );
    expect(res.isError).toBe(false);
  });

  it("opens the order when the phone matches in another format", async () => {
    mockFetch(orderRoutes(makeOrder()));
    const res = await server.call(
      "yampi_get_order",
      { order_number: "1042", phone: "(11) 91234-5678" },
      NOBODY,
    );
    expect(res.isError).toBe(false);
  });

  it("refuses a mismatched email without revealing the order", async () => {
    mockFetch(orderRoutes(makeOrder()));
    const res = await server.call(
      "yampi_get_order",
      { order_number: "1042", email: "x@example.com" },
      NOBODY,
    );
    expect(res.error.details).toMatchObject({ reason: "IDENTITY_MISMATCH" });
    expect(res.text).not.toMatch(/ana@example.com/);
  });

  it("lets the verified owner in without asking", async () => {
    mockFetch(orderRoutes(makeOrder()));
    const res = await server.call(
      "yampi_get_order",
      { order_number: "1042" },
      verified({ email: "ana@example.com" }),
    );
    expect(res.isError).toBe(false);
  });
});

describe("yampi_get_order_tracking", () => {
  it("returns the tracking code, link and newest carrier event first", async () => {
    const order = makeOrder({
      status: "on_carriage",
      track_code: "QB123BR",
      track_url: "https://rastreio.test/QB123BR",
    });
    mockFetch(
      orderRoutes(order, {
        tracking: [
          {
            id: 1,
            status: "Objeto postado",
            locale: "IBITINGA/SP",
            date: { date: "2026-12-02 09:00:00" },
          },
          {
            id: 2,
            status: "Objeto em trânsito",
            locale: "CAJAMAR/SP",
            date: { date: "2026-12-03 18:00:00" },
          },
        ],
      }),
    );
    const { data } = await server.call("yampi_get_order_tracking", { order_id: "900" });
    expect(data).toMatchObject({ trackCode: "QB123BR", hasShipped: true, delivered: false });
    expect(data.events[0]).toMatchObject({ status: "Objeto em trânsito", location: "CAJAMAR/SP" });
  });

  it("says nothing has shipped when there is no history (404)", async () => {
    const order = makeOrder();
    const routes = orderRoutes(order).filter((r) => !String(r.path).endsWith("/tracking"));
    routes.push({
      method: "GET",
      path: `${BASE}/orders/900/tracking`,
      reply: () => ({ status: 404, body: {} }),
    });
    mockFetch(routes);
    const { data } = await server.call("yampi_get_order_tracking", { order_id: "900" });
    expect(data).toMatchObject({ hasShipped: false, events: [] });
  });
});

describe("yampi_cancel_order", () => {
  it("cancels an unpaid, undispatched order with Yampi's cancelled status", async () => {
    const { calls } = mockFetch(orderRoutes(makeOrder()));
    const res = await server.call("yampi_cancel_order", {
      order_id: "900",
      reason: "Customer changed their mind",
    });
    expect(res.isError).toBe(false);
    const put = writes(calls);
    expect(put).toHaveLength(1);
    expect(put[0].body).toEqual({
      status_id: 8,
      status_details: "[Support assistant] Customer changed their mind",
    });
    expect(res.data).toMatchObject({
      status: "CANCELLED",
      orderStatus: "cancelled",
      moneyMovedByThisCall: false,
    });
  });

  it("refuses a paid order until the agent confirms, and writes nothing", async () => {
    const { calls } = mockFetch(
      orderRoutes(makeOrder({ status: "paid", transactions: [cardTransaction()] })),
    );
    const res = await server.call("yampi_cancel_order", {
      order_id: "900",
      reason: "Duplicate order",
    });
    expect(res.error.code).toBe("PRECONDITION");
    expect(res.text).toMatch(/confirm_paid_cancellation/);
    expect(writes(calls)).toHaveLength(0);
  });

  it("cancels a paid card order once confirmed and points to the card refund", async () => {
    mockFetch(orderRoutes(makeOrder({ status: "paid", transactions: [cardTransaction()] })));
    const res = await server.call("yampi_cancel_order", {
      order_id: "900",
      reason: "Duplicate order",
      confirm_paid_cancellation: true,
    });
    expect(res.data.detail).toMatch(/yampi_refund_card_payment/);
  });

  it.each([
    ["a tracking code", { track_code: "QB123BR" }],
    ["a shipping label", { labels: { data: [{ id: 1 }] } }],
    ["delivery", { delivered: true }],
    ["a status not known to be pre-dispatch", { status: "on_carriage" }],
    ["an already cancelled order", { status: "cancelled" }],
  ])("refuses after %s, and writes nothing", async (_label, overrides) => {
    const { calls } = mockFetch(orderRoutes(makeOrder(overrides)));
    const res = await server.call("yampi_cancel_order", {
      order_id: "900",
      reason: "Changed mind",
    });
    expect(res.error.code).toBe("PRECONDITION");
    expect(writes(calls)).toHaveLength(0);
  });

  it("refuses when the store has no cancelled status", async () => {
    const { calls } = mockFetch(
      orderRoutes(makeOrder(), { statuses: [{ id: 3, alias: "waiting_payment" }] }),
    );
    const res = await server.call("yampi_cancel_order", {
      order_id: "900",
      reason: "Changed mind",
    });
    expect(res.error.code).toBe("PRECONDITION");
    expect(writes(calls)).toHaveLength(0);
  });

  it("refuses an unverified shopper without a matching email, and writes nothing", async () => {
    const { calls } = mockFetch(orderRoutes(makeOrder()));
    const res = await server.call(
      "yampi_cancel_order",
      { order_id: "900", reason: "Changed mind", email: "x@example.com" },
      NOBODY,
    );
    expect(res.error.code).toBe("PRECONDITION");
    expect(writes(calls)).toHaveLength(0);
  });

  it("reports OUTCOME_UNKNOWN when the cancel write fails with a 5xx", async () => {
    const routes = orderRoutes(makeOrder()).filter(
      (r) => !(r.method === "PUT" && r.path === `${BASE}/orders/900`),
    );
    routes.push({
      method: "PUT",
      path: `${BASE}/orders/900`,
      reply: () => ({ status: 502, body: {} }),
    });
    const { calls } = mockFetch(routes);
    const res = await server.call("yampi_cancel_order", {
      order_id: "900",
      reason: "Changed mind",
    });
    expect(res.error.code).toBe("OUTCOME_UNKNOWN");
    expect(writes(calls)).toHaveLength(1);
  });
});

describe("yampi_update_shipping_address", () => {
  it("merges the changed fields into the full address Yampi requires", async () => {
    const { calls } = mockFetch(orderRoutes(makeOrder()));
    const res = await server.call("yampi_update_shipping_address", {
      order_id: "900",
      number: "1600",
      complement: "apto 12",
      zip_code: "01404-001",
    });
    expect(res.isError).toBe(false);
    const put = writes(calls)[0];
    expect(put.path).toBe(`${BASE}/orders/900/addresses/55`);
    expect(put.body).toMatchObject({
      receiver: "Ana Souza",
      street: "Alameda Campinas",
      number: "1600",
      complement: "apto 12",
      neighborhood: "Jardim Paulista",
      city: "São Paulo",
      uf: "SP",
      zip_code: "01404001",
    });
    expect(res.data.summary).toMatch(/1600/);
  });

  it("rejects a malformed CEP before calling Yampi", async () => {
    const { calls } = mockFetch(orderRoutes(makeOrder()));
    const res = await server.call("yampi_update_shipping_address", {
      order_id: "900",
      zip_code: "123",
    });
    expect(res.error.code).toBe("BAD_INPUT");
    expect(calls).toHaveLength(0);
  });

  it("refuses once a tracking code exists, and writes nothing", async () => {
    const { calls } = mockFetch(orderRoutes(makeOrder({ track_code: "QB1" })));
    const res = await server.call("yampi_update_shipping_address", {
      order_id: "900",
      number: "10",
    });
    expect(res.error.code).toBe("PRECONDITION");
    expect(writes(calls)).toHaveLength(0);
  });

  it("refuses store pickup orders", async () => {
    const { calls } = mockFetch(
      orderRoutes(makeOrder({ pickup_address: { data: { id: 1, city: "São Paulo" } } })),
    );
    const res = await server.call("yampi_update_shipping_address", {
      order_id: "900",
      number: "10",
    });
    expect(res.text).toMatch(/store pickup/);
    expect(writes(calls)).toHaveLength(0);
  });
});

describe("yampi_add_order_note", () => {
  it("posts a prefixed comment", async () => {
    const { calls } = mockFetch(orderRoutes(makeOrder()));
    const res = await server.call("yampi_add_order_note", {
      order_id: "900",
      note: "Customer asked for gift wrap",
    });
    expect(writes(calls)[0].body).toEqual({
      comments: "[Support assistant] Customer asked for gift wrap",
    });
    expect(res.data.commentId).toBe(321);
  });
});

describe("dispatchState / paymentInfo", () => {
  it("treats handling_products as still pre-dispatch", () => {
    expect(dispatchState(makeOrder({ status: "handling_products" })).preDispatch).toBe(true);
  });

  it("flags an overdue boleto", () => {
    const order = makeOrder({ transactions: [billetTransaction({ billet_date: "2026-11-01" })] });
    const info = paymentInfo(order, { now: "2026-12-07" });
    expect(info.billet).toMatchObject({ overdue: true, url: "https://boleto.test/701" });
  });

  it("flags an expired Pix", () => {
    const order = makeOrder({
      pix: { data: { pix_qr_code: "X", pix_expiration_date: "2026-12-01 12:30:00" } },
    });
    expect(paymentInfo(order, { now: "2026-12-07" }).pix.state).toBe("expired");
  });

  it("reports a refused card with the gateway's reason", () => {
    const order = makeOrder({
      transactions: [
        cardTransaction({
          status: "refused",
          captured: false,
          error_message: "Saldo insuficiente",
        }),
      ],
    });
    expect(paymentInfo(order).card.refusalReason).toBe("Saldo insuficiente");
  });

  it("reads PHP-style dates with their time zone", () => {
    const order = makeOrder({ created_at: ts("2026-12-01 08:00:00") });
    expect(summarizeOrder(order).createdAt).toBe("2026-12-01 08:00:00 America/Sao_Paulo");
  });
});
