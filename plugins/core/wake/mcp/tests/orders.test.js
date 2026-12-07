import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { order, tracking, orderRoutes } = require("./fixtures");
const { createFakeServer, mockFetch, verified, NOBODY } = require("./harness");
const { registerOrderTools } = require("../tools/orders");
const { orderIdFrom } = require("../lib/orders");

function server() {
  const s = createFakeServer();
  registerOrderTools(s);
  return s;
}

const SHOPPER = { email: "ana@example.com" };

describe("wake_get_order", () => {
  it("merges the order, status names, history, tracking and invoice", async () => {
    const { calls } = mockFetch(orderRoutes(order({ situacaoPedidoId: 3 }), { trackingReply: tracking() }));
    const res = await server().call("wake_get_order", { order_number: "#2042", ...SHOPPER }, NOBODY);
    expect(res.isError).toBe(false);
    expect(res.data.number).toBe(2042);
    expect(res.data.status).toMatchObject({ id: 3, name: "Enviado", description: "Pedido com a transportadora" });
    expect(res.data.totals).toMatchObject({ currency: "BRL", total: "171.28", shipping: "21.38", discount: "10.00" });
    expect(res.data.payments[0]).toMatchObject({
      method: "Cartão Mercado Pago",
      installments: 3,
      installmentValue: "57.09",
      cardBrand: "Mastercard",
      boleto: null,
      pix: null,
    });
    expect(res.data.lineItems[0]).toMatchObject({ sku: "724683", quantity: 1, unitPrice: "159.90", options: ["Tamanho: 38"] });
    expect(res.data.shipping).toMatchObject({ method: "PAC", carrier: "Correios", deliveryTime: "7 dias úteis", storePickup: false });
    expect(res.data.deliveryAddress).toMatchObject({ city: "Rio de Janeiro", zipcode: "21041040" });
    expect(res.data.shipments[0]).toMatchObject({
      carrier: "Correios",
      trackingCode: "AA123456789BR",
      shippedAt: "2026-12-01T10:00:00Z",
      deliveredAt: null,
      invoice: { number: "12345", series: "1", url: "https://nfe.example.com/danfe/12345" },
    });
    expect(res.data.statusHistory.map((h) => h.status)).toEqual(["Aguardando Pagamento", "Pago"]);
    expect(res.data.supportSummary).toMatchObject({
      isPaid: true,
      awaitingPayment: false,
      isCancelled: false,
      dispatched: true,
      invoiced: true,
      agentCanChangeOrder: false,
    });
    expect(calls.map((c) => c.path)).toContain("/pedidos/2042/rastreamento");
    expect(calls.find((c) => c.path === "/pedidos/2042/rastreamento").query.get("camposAdicionais")).toBe("DataEstimadaEntrega");
  });

  it("never returns card data, internal notes, staff emails, cost price or custom attributes", async () => {
    mockFetch(orderRoutes(order(), { trackingReply: tracking() }));
    const res = await server().call("wake_get_order", { order_number: "2042", ...SHOPPER }, NOBODY);
    expect(res.data.publicNotes).toEqual([{ note: "Cliente pediu embrulho", at: "2026-11-30T13:00:00Z" }]);
    expect(res.text).not.toMatch(/5555|card-token|"123"|Fraude|loja\.com|precoCusto|vip-interno|1234578|svc-secret|<nfe/);
  });

  it("offers the Pix code again while the order waits for payment", async () => {
    const unpaid = order({
      situacaoPedidoId: 1,
      dataPagamento: null,
      pagamento: [
        {
          formaPagamentoId: 14406,
          numeroParcelas: 1,
          valorTotal: 171.28,
          pix: { qrCode: "00020126580014br.gov.bcb.pix", qrCodeExpiracao: "2026-12-01T12:00:00Z" },
        },
      ],
    });
    mockFetch(orderRoutes(unpaid));
    const res = await server().call("wake_get_order", { order_number: "2042", ...SHOPPER }, NOBODY);
    expect(res.data.supportSummary).toMatchObject({ isPaid: false, awaitingPayment: true, dispatched: false });
    expect(res.data.payments[0]).toMatchObject({ method: "Novo Gateway - Pix", pix: { copyPaste: "00020126580014br.gov.bcb.pix" } });
    expect(res.data.shipments).toEqual([]);
  });

  it("flags a cancelled order from the store's status name", async () => {
    mockFetch(orderRoutes(order({ situacaoPedidoId: 4 })));
    const res = await server().call("wake_get_order", { order_number: "2042", ...SHOPPER }, NOBODY);
    expect(res.data.supportSummary).toMatchObject({ isCancelled: true, isPaid: false, awaitingPayment: false });
  });

  it("never opens the order on a CPF alone", async () => {
    mockFetch(orderRoutes(order()));
    const res = await server().call("wake_get_order", { order_number: "2042", cpf: "140.937.717-23" }, NOBODY);
    expect(res.error).toMatchObject({ code: "PRECONDITION", details: { reason: "IDENTITY_REQUIRED" } });
    expect(res.text).not.toMatch(/Ana|14093771723|ana@example/);
  });

  it("checks a CPF in addition to the email, in any punctuation", async () => {
    mockFetch(orderRoutes(order()));
    const both = await server().call(
      "wake_get_order",
      { order_number: "2042", email: "ana@example.com", cpf: "14093771723" },
      NOBODY,
    );
    expect(both.isError).toBe(false);
    const wrong = await server().call(
      "wake_get_order",
      { order_number: "2042", email: "ana@example.com", cpf: "529.982.247-25" },
      NOBODY,
    );
    expect(wrong.error).toMatchObject({ code: "PRECONDITION", details: { reason: "IDENTITY_MISMATCH" } });
    expect(wrong.text).not.toMatch(/Ana|14093771723/);
  });

  it("refuses an email that does not match, without echoing the order", async () => {
    mockFetch(orderRoutes(order()));
    const res = await server().call("wake_get_order", { order_number: "2042", email: "eve@example.com" }, NOBODY);
    expect(res.error).toMatchObject({ code: "PRECONDITION", details: { reason: "IDENTITY_MISMATCH" } });
    expect(res.text).not.toMatch(/Ana|ana@example|Rio de Janeiro/);
  });

  it("matches the phone on the customer record", async () => {
    mockFetch(orderRoutes(order()));
    const res = await server().call("wake_get_order", { order_number: "2042", phone: "+55 (21) 98765-4321" }, NOBODY);
    expect(res.isError).toBe(false);
  });

  it("lets the verified customer open their own order without retyping anything", async () => {
    mockFetch(orderRoutes(order()));
    const res = await server().call("wake_get_order", { order_number: "2042" }, verified({ email: "ANA@example.com" }));
    expect(res.isError).toBe(false);
  });

  it("does not let a verified customer open someone else's order", async () => {
    mockFetch(orderRoutes(order()));
    const res = await server().call("wake_get_order", { order_number: "2042" }, verified({ email: "eve@example.com" }));
    expect(res.error.code).toBe("PRECONDITION");
  });

  it("returns NOT_FOUND with next steps for an unknown number", async () => {
    mockFetch([
      { method: "GET", path: "/pedidos/999", reply: () => ({ status: 422, body: { resultadoOperacao: false, codigo: 15141, mensagem: "Pedido inválido" } }) },
    ]);
    const res = await server().call("wake_get_order", { order_number: "999", ...SHOPPER });
    expect(res.error.code).toBe("NOT_FOUND");
    expect(res.error.message).toMatch(/wake_list_customer_orders/);
  });

  it("routes a marketplace order number to the marketplace", async () => {
    mockFetch([]);
    const res = await server().call("wake_get_order", { order_number: "701-1234567-1234567", ...SHOPPER });
    expect(res.error.code).toBe("NOT_FOUND");
    expect(res.error.message).toMatch(/Amazon/);
  });

  it("rejects something that is not an order number", async () => {
    mockFetch([]);
    const res = await server().call("wake_get_order", { order_number: "abc-xyz", ...SHOPPER });
    expect(res.error.code).toBe("BAD_INPUT");
  });

  it("maps a refused token to AUTH_FAILED", async () => {
    mockFetch([{ method: "GET", path: "/pedidos/2042", reply: () => ({ status: 401, body: {} }) }]);
    const res = await server().call("wake_get_order", { order_number: "2042", ...SHOPPER });
    expect(res.error.code).toBe("AUTH_FAILED");
  });

  it("maps a long rate limit to RATE_LIMITED", async () => {
    mockFetch([{ method: "GET", path: "/pedidos/2042", reply: () => ({ status: 429, body: {}, headers: { "Retry-After": "60" } }) }]);
    const res = await server().call("wake_get_order", { order_number: "2042", ...SHOPPER });
    expect(res.error).toMatchObject({ code: "RATE_LIMITED", retryable: true });
  });

  it("does not claim 'not shipped' when tracking cannot be read", async () => {
    mockFetch(orderRoutes(order(), { trackingReply: { status: 403, body: {} } }));
    const res = await server().call("wake_get_order", { order_number: "2042", ...SHOPPER });
    expect(res.data.supportSummary.trackingKnown).toBe(false);
    expect(res.data.next).toMatch(/Do not tell the customer the order has not shipped/);
  });
});

describe("wake_get_order_tracking", () => {
  it("returns carrier, code, link and invoice", async () => {
    mockFetch(orderRoutes(order({ situacaoPedidoId: 3 }), { trackingReply: [tracking()] }));
    const res = await server().call("wake_get_order_tracking", { order_number: "2042", ...SHOPPER });
    expect(res.data).toMatchObject({ number: 2042, status: "Enviado", estimatedDelivery: "2026-12-08T00:00:00", next: null });
    expect(res.data.shipments[0]).toMatchObject({
      trackingCode: "AA123456789BR",
      trackingUrl: expect.stringContaining("correios"),
      invoice: { accessKey: "33261212345678000199550010000123451000123456" },
    });
  });

  it("says nothing has shipped when there is no tracking yet", async () => {
    mockFetch(orderRoutes(order()));
    const res = await server().call("wake_get_order_tracking", { order_number: "2042", ...SHOPPER });
    expect(res.data.shipments).toEqual([]);
    expect(res.data.next).toMatch(/No tracking code yet/);
  });

  it("gives the code to check on the carrier site when there is no link", async () => {
    mockFetch(orderRoutes(order(), { trackingReply: tracking({ urlRastreamento: "", urlRastreamentoContratofrete: "" }) }));
    const res = await server().call("wake_get_order_tracking", { order_number: "2042", ...SHOPPER });
    expect(res.data.next).toMatch(/carrier's site/);
  });

  it("gates on identity before reading tracking", async () => {
    const { calls } = mockFetch(orderRoutes(order(), { trackingReply: tracking() }));
    const res = await server().call("wake_get_order_tracking", { order_number: "2042" }, NOBODY);
    expect(res.error.details.reason).toBe("IDENTITY_REQUIRED");
    expect(calls.some((c) => c.path.endsWith("/rastreamento"))).toBe(false);
  });
});

describe("orderIdFrom", () => {
  it("accepts what shoppers type", () => {
    expect(orderIdFrom(" #2042 ")).toBe("2042");
    expect(orderIdFrom("pedido nº 2042")).toBe("2042");
  });
});
