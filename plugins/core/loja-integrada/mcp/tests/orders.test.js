import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { STATUS, order, orderRoutes } = require("./fixtures");
const { createFakeServer, mockFetch, verified, STAFF, NOBODY } = require("./harness");
const { registerOrderTools } = require("../tools/orders");
const { enrichOrder, orderNumberFrom } = require("../lib/orders");

function server() {
  const s = createFakeServer();
  registerOrderTools(s);
  return s;
}

const SHOPPER = { email: "ana@example.com" };

describe("loja_integrada_get_order", () => {
  it("reads the order, status history and Enviali tracking and summarises it", async () => {
    const o = order({
      situacao: STATUS.pedido_enviado,
      envios: [{ ...order().envios[0], objeto: "AD401199439BR" }],
    });
    const { calls } = mockFetch(orderRoutes(o));
    const res = await server().call(
      "loja_integrada_get_order",
      { order_number: "#165", ...SHOPPER },
      NOBODY,
    );
    expect(res.isError).toBe(false);
    expect(res.data.number).toBe(165);
    expect(res.data.status).toMatchObject({ code: "pedido_enviado", name: "Pedido Enviado" });
    expect(res.data.status.meaning).toMatch(/carrier/);
    expect(res.data.totals).toMatchObject({ total: "32.48", shipping: "21.38", currency: "BRL" });
    expect(res.data.payments[0]).toMatchObject({
      method: "PagSeguro V2",
      cardBrand: "Mastercard",
      installments: 1,
    });
    expect(res.data.shipments[0]).toMatchObject({
      trackingCode: "AD401199439BR",
      method: "Enviali PAC",
      deliveryDays: 7,
    });
    expect(res.data.shipments[0].carrierTracking.latestEvent.description).toMatch(/transferência/);
    // The Enviali recipient block is never passed through.
    expect(JSON.stringify(res.data.shipments)).not.toMatch(/recipient/);
    expect(res.data.statusHistory.map((h) => h.status)).toEqual(["pedido_efetuado", "pedido_pago"]);
    expect(res.data.supportSummary).toMatchObject({
      isPaid: true,
      dispatched: true,
      isCancellable: false,
      refundCanBeExecutedByAgent: false,
    });
    expect(calls[0].init.headers.Authorization).toBe("chave_api store-key aplicacao app-key");
    expect(calls[0].path).toBe("/v1/pedido/165");
  });

  it("never opens the order on a CPF alone", async () => {
    mockFetch(orderRoutes(order()));
    const res = await server().call(
      "loja_integrada_get_order",
      { order_number: "165", cpf: "140.937.717-23" },
      NOBODY,
    );
    expect(res.error).toMatchObject({
      code: "PRECONDITION",
      details: { reason: "IDENTITY_REQUIRED" },
    });
    expect(res.text).not.toMatch(/Ana|14093771723|ana@example/);
  });

  it("checks a CPF in addition to the email, in any punctuation", async () => {
    mockFetch(orderRoutes(order()));
    const both = await server().call(
      "loja_integrada_get_order",
      { order_number: "165", email: "ana@example.com", cpf: "140.937.717-23" },
      NOBODY,
    );
    expect(both.isError).toBe(false);
    expect(both.data.supportSummary.isCancellable).toBe(true);

    const wrong = await server().call(
      "loja_integrada_get_order",
      { order_number: "165", email: "ana@example.com", cpf: "529.982.247-25" },
      NOBODY,
    );
    expect(wrong.error).toMatchObject({
      code: "PRECONDITION",
      details: { reason: "IDENTITY_MISMATCH" },
    });
    expect(wrong.text).not.toMatch(/Ana|14093771723/);
  });

  it("asks for an identity when none was given", async () => {
    mockFetch(orderRoutes(order()));
    const res = await server().call("loja_integrada_get_order", { order_number: "165" }, NOBODY);
    expect(res.error).toMatchObject({
      code: "PRECONDITION",
      details: { reason: "IDENTITY_REQUIRED" },
    });
  });

  it("lets the verified customer open their own order without retyping anything", async () => {
    mockFetch(orderRoutes(order()));
    const res = await server().call(
      "loja_integrada_get_order",
      { order_number: "165" },
      verified({ email: "ANA@example.com" }),
    );
    expect(res.isError).toBe(false);
  });

  it("matches the phone on the customer record", async () => {
    mockFetch(orderRoutes(order()));
    const res = await server().call(
      "loja_integrada_get_order",
      { order_number: "165", phone: "+55 (21) 98765-4321" },
      NOBODY,
    );
    expect(res.isError).toBe(false);
  });

  it("asks for an identity before looking the order up", async () => {
    const { calls } = mockFetch(orderRoutes(order()));
    for (const tool of [
      "loja_integrada_get_order",
      "loja_integrada_get_order_tracking",
      "loja_integrada_cancel_order",
      "loja_integrada_request_cancellation",
    ]) {
      const res = await server().call(tool, { order_number: "165" }, NOBODY);
      expect(res.error.details.reason).toBe("IDENTITY_REQUIRED");
    }
    expect(calls).toHaveLength(0);
  });

  it.each([
    ["an anonymous shopper", { email: "other@example.com" }, NOBODY],
    ["a verified customer", {}, verified({ email: "other@example.com" })],
  ])("answers %s the same for an unknown number and another's order", async (_who, given, who) => {
    mockFetch(orderRoutes(order()));
    const known = await server().call(
      "loja_integrada_get_order",
      { order_number: "165", ...given },
      who,
    );
    const unknown = await server().call(
      "loja_integrada_get_order",
      { order_number: "999", ...given },
      who,
    );
    expect(known.error.code).toBe("PRECONDITION");
    expect(unknown.error).toEqual(known.error);
  });

  it("returns NOT_FOUND with next steps to staff for an unknown number", async () => {
    mockFetch([
      { method: "GET", path: "/v1/pedido/999", reply: () => ({ status: 404, body: {} }) },
    ]);
    const res = await server().call("loja_integrada_get_order", { order_number: "999" }, STAFF);
    expect(res.error.code).toBe("NOT_FOUND");
    expect(res.error.message).toMatch(/loja_integrada_list_customer_orders/);
  });

  it("rejects something that is not an order number", async () => {
    mockFetch([]);
    const res = await server().call("loja_integrada_get_order", { order_number: "abc-xyz" });
    expect(res.error.code).toBe("BAD_INPUT");
  });

  it("maps a refused key to AUTH_FAILED", async () => {
    mockFetch([
      { method: "GET", path: "/v1/pedido/165", reply: () => ({ status: 401, body: {} }) },
    ]);
    const res = await server().call("loja_integrada_get_order", {
      order_number: "165",
      ...SHOPPER,
    });
    expect(res.error.code).toBe("AUTH_FAILED");
    expect(res.error.message).toMatch(/Chave para API/);
  });
});

describe("loja_integrada_get_order_tracking", () => {
  it("says nothing has shipped when there is no tracking code", async () => {
    const { calls } = mockFetch(orderRoutes(order()));
    const res = await server().call("loja_integrada_get_order_tracking", {
      order_number: "165",
      ...SHOPPER,
    });
    expect(res.data.shipments[0].trackingCode).toBeNull();
    expect(res.data.next).toMatch(/No tracking code yet/);
    expect(calls.some((c) => c.path.startsWith("/enviali"))).toBe(false);
  });

  it("gives the code to check on the carrier site when Enviali does not track it", async () => {
    const o = order({ envios: [{ ...order().envios[0], objeto: "PJ258408862BR" }] });
    mockFetch(orderRoutes(o, { tracking: null }));
    const res = await server().call("loja_integrada_get_order_tracking", {
      order_number: "165",
      ...SHOPPER,
    });
    expect(res.data.shipments[0]).toMatchObject({
      trackingCode: "PJ258408862BR",
      carrierTracking: null,
    });
    expect(res.data.next).toMatch(/carrier's site/);
  });
});

describe("loja_integrada_cancel_order", () => {
  it("cancels an unpaid, undispatched order", async () => {
    let body;
    mockFetch(
      orderRoutes(order({ situacao: STATUS.pedido_efetuado }), {
        onStatus: (ctx) => (body = ctx.body),
      }),
    );
    const res = await server().call("loja_integrada_cancel_order", {
      order_number: "165",
      ...SHOPPER,
    });
    expect(res.isError).toBe(false);
    expect(body).toEqual({ codigo: "pedido_cancelado" });
    expect(res.data).toMatchObject({
      status: "CANCELLED",
      orderStatus: "pedido_cancelado",
      moneyMoved: false,
    });
  });

  it("needs confirmation for a paid order and never writes without it", async () => {
    const { calls } = mockFetch(orderRoutes(order()));
    const res = await server().call("loja_integrada_cancel_order", {
      order_number: "165",
      ...SHOPPER,
    });
    expect(res.error.code).toBe("PRECONDITION");
    expect(res.error.message).toMatch(/confirm_paid_cancellation/);
    expect(calls.some((c) => c.method === "PUT")).toBe(false);
  });

  it("cancels a paid order once confirmed and says no money moved", async () => {
    mockFetch(orderRoutes(order()));
    const res = await server().call("loja_integrada_cancel_order", {
      order_number: "165",
      ...SHOPPER,
      confirm_paid_cancellation: true,
    });
    expect(res.data.moneyMoved).toBe(false);
    expect(res.data.detail).toMatch(/payment provider/);
  });

  it("refuses once a tracking code is recorded", async () => {
    const o = order({ envios: [{ ...order().envios[0], objeto: "AD401199439BR" }] });
    const { calls } = mockFetch(orderRoutes(o));
    const res = await server().call("loja_integrada_cancel_order", {
      order_number: "165",
      ...SHOPPER,
      confirm_paid_cancellation: true,
    });
    expect(res.error.code).toBe("PRECONDITION");
    expect(res.error.message).toMatch(/AD401199439BR/);
    expect(calls.some((c) => c.method === "PUT")).toBe(false);
  });

  it("points an invoiced order to a cancellation request", async () => {
    mockFetch(orderRoutes(order({ situacao: STATUS.faturado })));
    const res = await server().call("loja_integrada_cancel_order", {
      order_number: "165",
      ...SHOPPER,
      confirm_paid_cancellation: true,
    });
    expect(res.error.message).toMatch(/loja_integrada_request_cancellation/);
  });

  it("refuses an already-cancelled order", async () => {
    mockFetch(orderRoutes(order({ situacao: STATUS.pedido_cancelado })));
    const res = await server().call("loja_integrada_cancel_order", {
      order_number: "165",
      ...SHOPPER,
    });
    expect(res.error.message).toMatch(/already cancelled/);
  });

  it("never writes for someone who does not own the order", async () => {
    const { calls } = mockFetch(orderRoutes(order({ situacao: STATUS.pedido_efetuado })));
    const res = await server().call(
      "loja_integrada_cancel_order",
      { order_number: "165", email: "other@example.com" },
      NOBODY,
    );
    expect(res.error.code).toBe("PRECONDITION");
    expect(calls.some((c) => c.method === "PUT")).toBe(false);
  });

  it("reports OUTCOME_UNKNOWN when the status change fails server-side, without retrying", async () => {
    const o = order({ situacao: STATUS.pedido_efetuado });
    const routes = orderRoutes(o).filter((r) => r.method !== "PUT");
    let puts = 0;
    routes.push({
      method: "PUT",
      path: `/v1/situacao/pedido/${o.numero}`,
      reply: () => {
        puts += 1;
        return { status: 502, body: {} };
      },
    });
    mockFetch(routes);
    const res = await server().call("loja_integrada_cancel_order", {
      order_number: "165",
      ...SHOPPER,
    });
    expect(res.error.code).toBe("OUTCOME_UNKNOWN");
    expect(puts).toBe(1);
  });
});

describe("loja_integrada_request_cancellation", () => {
  it("flags an invoiced order for the store team", async () => {
    let body;
    mockFetch(
      orderRoutes(order({ situacao: STATUS.faturado }), { onStatus: (ctx) => (body = ctx.body) }),
    );
    const res = await server().call("loja_integrada_request_cancellation", {
      order_number: "165",
      ...SHOPPER,
    });
    expect(body).toEqual({ codigo: "cancelamento_solicitado" });
    expect(res.data).toMatchObject({
      orderStatus: "cancelamento_solicitado",
      alreadyRequested: false,
      moneyMoved: false,
    });
    expect(res.data.summary).toMatch(/payment provider/);
  });

  it("does not write twice when already requested", async () => {
    const { calls } = mockFetch(orderRoutes(order({ situacao: STATUS.cancelamento_solicitado })));
    const res = await server().call("loja_integrada_request_cancellation", {
      order_number: "165",
      ...SHOPPER,
    });
    expect(res.data.alreadyRequested).toBe(true);
    expect(calls.some((c) => c.method === "PUT")).toBe(false);
  });

  it("refuses a shipped order", async () => {
    const { calls } = mockFetch(orderRoutes(order({ situacao: STATUS.pedido_enviado })));
    const res = await server().call("loja_integrada_request_cancellation", {
      order_number: "165",
      ...SHOPPER,
    });
    expect(res.error.code).toBe("PRECONDITION");
    expect(res.error.message).toMatch(/return/);
    expect(calls.some((c) => c.method === "PUT")).toBe(false);
  });
});

describe("helpers", () => {
  it("parses order numbers leniently", () => {
    expect(orderNumberFrom(" #1042 ")).toBe("1042");
    expect(orderNumberFrom("pedido 1042")).toBe("1042");
  });

  it("flags awaiting payment with the payment deadline", () => {
    const e = enrichOrder(order({ situacao: STATUS.pedido_efetuado }));
    expect(e.supportSummary).toMatchObject({ awaitingPayment: true, isPaid: false });
    expect(e.paymentDeadline).toBe("2026-12-06T12:28:05.782308");
  });
});
