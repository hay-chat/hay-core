/**
 * The order tools end to end against a stubbed Olist ERP API: which requests
 * they issue, what they return, and what they refuse.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch, verified, NOBODY, STAFF } = require("./harness");
const { registerOrderTools, appendNote } = require("../tools/orders");
const { order, orderRow, contact, customer, invoice, list } = require("./fixtures");

let server;
beforeEach(() => {
  process.env.OLIST_ERP_ACCESS_TOKEN = "tok";
  server = createFakeServer();
  registerOrderTools(server);
});

const error = (res) => JSON.parse(res.text);
const MARIA = verified({ email: "maria@example.com" });
const requests = (calls) =>
  calls.map((c) => `${c.method} ${c.path}${c.query.size ? `?${c.query}` : ""}`);

describe("olisterp_find_customer_orders", () => {
  it("lists the verified customer's orders by CPF, newest first", async () => {
    const { calls } = mockFetch([
      {
        path: "/public-api/v3/pedidos",
        reply: () =>
          list([
            orderRow({
              id: 1,
              numeroPedido: 1001,
              dataCriacao: "2026-10-01 10:00:00",
              situacao: 6,
            }),
            orderRow(),
          ]),
      },
    ]);
    const res = await server.call(
      "olisterp_find_customer_orders",
      { document: "123.456.789-09" },
      MARIA,
    );
    expect(requests(calls)).toEqual([
      "GET /public-api/v3/pedidos?cpfCnpj=12345678909&orderBy=desc&limit=20",
    ]);
    expect(res.isError).toBe(false);
    expect(res.data.orders.map((o) => o.number)).toEqual([1042, 1001]);
    expect(res.data.orders[0]).toMatchObject({
      order_id: 9001,
      status: "Enviada",
      stage: "shipped",
      totalBRL: 209.8,
      channel: "Loja Nuvemshop",
      trackingCode: "QB123456789BR",
    });
    expect(res.data.summary).toBe(
      "Found 2 orders. Most recent: order 1042, Enviada, placed 2026-11-19 09:12:00.",
    );
  });

  it("finds orders by email through the customer's ERP contact", async () => {
    const { calls } = mockFetch([
      { path: "/public-api/v3/contatos", reply: () => list([contact()]) },
      {
        path: "/public-api/v3/pedidos",
        // A namesake's order (another contact id) is dropped.
        reply: () => list([orderRow(), orderRow({ id: 2, cliente: { id: 777, email: "x@y.z" } })]),
      },
    ]);
    const res = await server.call("olisterp_find_customer_orders", {}, MARIA);
    expect(requests(calls)).toEqual([
      "GET /public-api/v3/contatos?email=maria%40example.com&limit=10",
      "GET /public-api/v3/pedidos?cpfCnpj=12345678909&orderBy=desc&limit=20",
    ]);
    expect(res.data.orders.map((o) => o.order_id)).toEqual([9001]);
  });

  it("returns only the verified customer's orders for a CPF", async () => {
    mockFetch([
      {
        path: "/public-api/v3/pedidos",
        reply: () =>
          list([
            orderRow({ cliente: { id: 9, email: "other@example.com", celular: "21988887777" } }),
          ]),
      },
    ]);
    const res = await server.call(
      "olisterp_find_customer_orders",
      { document: "12345678909" },
      MARIA,
    );
    expect(res.isError).toBe(true);
    expect(error(res).code).toBe("NOT_FOUND");
  });

  it("refuses an unverified customer without calling Olist", async () => {
    const { calls } = mockFetch([]);
    const res = await server.call(
      "olisterp_find_customer_orders",
      { document: "12345678909" },
      NOBODY,
    );
    expect(error(res).code).toBe("PRECONDITION");
    expect(calls).toHaveLength(0);
  });

  it("refuses to search someone else's email", async () => {
    const { calls } = mockFetch([]);
    const res = await server.call(
      "olisterp_find_customer_orders",
      { email: "other@example.com" },
      MARIA,
    );
    expect(error(res).code).toBe("PRECONDITION");
    expect(calls).toHaveLength(0);
  });

  it("rejects a malformed CPF before calling Olist", async () => {
    const { calls } = mockFetch([]);
    const res = await server.call("olisterp_find_customer_orders", { document: "123" }, MARIA);
    expect(error(res).code).toBe("BAD_INPUT");
    expect(calls).toHaveLength(0);
  });
});

describe("olisterp_get_order", () => {
  it("finds an order by number and returns status, tracking, invoice link and summary", async () => {
    const { calls } = mockFetch([
      { path: "/public-api/v3/pedidos", reply: () => list([orderRow()]) },
      { path: "/public-api/v3/pedidos/9001", reply: () => order() },
      {
        path: "/public-api/v3/notas/7001/link",
        reply: () => ({ link: "https://erp.example/danfe/7001" }),
      },
    ]);
    const res = await server.call("olisterp_get_order", { reference: "#1042" }, MARIA);

    expect(requests(calls)).toEqual([
      "GET /public-api/v3/pedidos?numero=1042&limit=5",
      "GET /public-api/v3/pedidos/9001",
      "GET /public-api/v3/notas/7001/link",
    ]);
    expect(res.isError).toBe(false);
    expect(res.data).toMatchObject({
      order_id: 9001,
      number: 1042,
      status: "Enviada",
      stage: "shipped",
      customerFirstName: "Maria",
      deliverTo: { city: "São Paulo", state: "SP" },
      shipping: { carrier: "Correios", method: "PAC", trackingCode: "QB123456789BR" },
      invoice: {
        number: "4127",
        status: "Autorizada",
        stage: "authorized",
        link: "https://erp.example/danfe/7001",
      },
      payment: { method: "Cartão de crédito", installments: 3 },
      totals: { orderBRL: 209.8, shippingBRL: 19.9 },
    });
    // Internal notes and the street address are not handed to the agent.
    expect(res.text).not.toMatch(/Cliente VIP|Rua das Flores|123\.456/);
    expect(res.data.summary).toMatch(/^Order 1042: Enviada \(Loja Nuvemshop\), carrier Correios/);
  });

  it("falls back to the store / marketplace order number", async () => {
    const { calls } = mockFetch([
      {
        path: "/public-api/v3/pedidos",
        reply: ({ query }) => (query.get("numeroPedidoEcommerce") ? list([orderRow()]) : list([])),
      },
      {
        path: "/public-api/v3/pedidos/9001",
        reply: () => order({ notaFiscal: null, idNotaFiscal: null }),
      },
    ]);
    const res = await server.call("olisterp_get_order", { reference: "55821" }, MARIA);
    expect(requests(calls)).toEqual([
      "GET /public-api/v3/pedidos?numero=55821&limit=5",
      "GET /public-api/v3/pedidos?numeroPedidoEcommerce=55821&limit=5",
      "GET /public-api/v3/pedidos/9001",
    ]);
    expect(res.data.invoice).toBeUndefined();
    expect(res.data.supportSummary.isInvoiced).toBe(false);
  });

  it("reads tracking from the invoice when the order has none", async () => {
    mockFetch([
      {
        path: "/public-api/v3/pedidos/9001",
        reply: () => order({ transportador: { nome: "Jadlog" } }),
      },
      { path: "/public-api/v3/notas/7001", reply: () => invoice({ codigoRastreamento: "JD999" }) },
      { path: "/public-api/v3/notas/7001/link", reply: () => ({ link: "https://erp.example/d" }) },
    ]);
    const res = await server.call("olisterp_get_order", { order_id: "9001" }, MARIA);
    expect(res.data.shipping).toMatchObject({ carrier: "Jadlog", trackingCode: "JD999" });
  });

  it("flags a shipped order that has not been delivered for too long", async () => {
    mockFetch([
      {
        path: "/public-api/v3/pedidos/9001",
        reply: () =>
          order({ dataEnvio: "2020-01-01 10:00:00", notaFiscal: null, idNotaFiscal: null }),
      },
    ]);
    const res = await server.call("olisterp_get_order", { order_id: "9001" }, MARIA);
    expect(res.data.supportSummary.tracking.isStale).toBe(true);
    expect(res.data.summary).toMatch(/it looks stuck/);
  });

  it("returns candidates to staff instead of guessing when several orders match", async () => {
    mockFetch([
      {
        path: "/public-api/v3/pedidos",
        reply: () => list([orderRow({ id: 1 }), orderRow({ id: 2 })]),
      },
    ]);
    const res = await server.call("olisterp_get_order", { reference: "NS-55821" }, STAFF);
    expect(error(res).code).toBe("BAD_INPUT");
    expect(error(res).details.matches.map((m) => m.order_id)).toEqual([1, 2]);
  });

  it("tells anyone else only how many orders share an ambiguous number", async () => {
    const theirs = order({ id: 1 });
    const other = order({
      id: 2,
      numeroPedido: 7777,
      cliente: customer({ id: 502, nome: "Bia", email: "bia@example.com", telefone: null, celular: null }),
    });
    const routes = () => [
      { path: "/public-api/v3/pedidos", reply: () => list([orderRow({ id: 1 }), orderRow({ id: 2 })]) },
      { path: "/public-api/v3/pedidos/1", reply: () => theirs },
      { path: "/public-api/v3/pedidos/2", reply: () => other },
    ];

    mockFetch(routes());
    const anon = await server.call("olisterp_get_order", { reference: "NS-55821" }, NOBODY);
    expect(error(anon)).toMatchObject({ code: "PRECONDITION", details: { reason: "IDENTITY_REQUIRED", count: 2 } });
    expect(error(anon).details.matches).toBeUndefined();
    expect(anon.text).not.toMatch(/7777|1042|Nuvemshop|Bia|Maria/);

    // The verified owner of one of them gets that order.
    mockFetch(routes());
    const own = await server.call("olisterp_get_order", { reference: "NS-55821" }, MARIA);
    expect(own.isError).toBe(false);
    expect(own.data.order_id).toBe(1);
    expect(own.text).not.toMatch(/7777|Bia/);
  });

  it("asks for the email or phone when the customer is not verified, and hides the order", async () => {
    mockFetch([{ path: "/public-api/v3/pedidos/9001", reply: () => order() }]);
    const res = await server.call("olisterp_get_order", { order_id: "9001" }, NOBODY);
    expect(error(res)).toMatchObject({
      code: "PRECONDITION",
      details: { reason: "IDENTITY_REQUIRED" },
    });

    const wrong = await server.call(
      "olisterp_get_order",
      { order_id: "9001", email: "someone@else.com" },
      NOBODY,
    );
    expect(error(wrong).details.reason).toBe("IDENTITY_MISMATCH");
    expect(wrong.text).not.toMatch(/maria|Maria|1042/);
  });

  it("opens the order for a shopper who gives the matching phone", async () => {
    mockFetch([
      {
        path: "/public-api/v3/pedidos/9001",
        reply: () => order({ notaFiscal: null, idNotaFiscal: null }),
      },
    ]);
    const res = await server.call(
      "olisterp_get_order",
      { order_id: "9001", phone: "+55 11 99999-0000" },
      NOBODY,
    );
    expect(res.isError).toBe(false);
  });

  it("answers NOT_FOUND with the next step", async () => {
    mockFetch([{ path: "/public-api/v3/pedidos", reply: () => ({ status: 404, body: null }) }]);
    const res = await server.call("olisterp_get_order", { reference: "1234" }, MARIA);
    expect(error(res).code).toBe("NOT_FOUND");
    expect(error(res).message).toMatch(/olisterp_find_customer_orders/);
  });

  it("tells the agent to reconnect when the token is rejected", async () => {
    mockFetch([{ path: "/public-api/v3/pedidos", reply: () => ({ status: 401, body: null }) }]);
    const res = await server.call("olisterp_get_order", { reference: "1042" }, MARIA);
    expect(error(res)).toMatchObject({ code: "AUTH_FAILED", retryable: false });
  });
});

describe("olisterp_add_order_note", () => {
  it("appends a stamped line, keeps the other fields and adds the marker", async () => {
    const { calls } = mockFetch([
      { path: "/public-api/v3/pedidos/9001", reply: () => order() },
      {
        method: "PUT",
        path: "/public-api/v3/pedidos/9001",
        reply: () => ({ status: 204, body: null }),
      },
      {
        method: "POST",
        path: "/public-api/v3/pedidos/9001/marcadores",
        reply: () => ({ status: 204, body: null }),
      },
    ]);
    const res = await server.call(
      "olisterp_add_order_note",
      { order_id: "9001", note: "Cliente pediu troca do tamanho", marker: "troca" },
      MARIA,
    );

    expect(requests(calls)).toEqual([
      "GET /public-api/v3/pedidos/9001",
      "PUT /public-api/v3/pedidos/9001",
      "POST /public-api/v3/pedidos/9001/marcadores",
    ]);
    const put = calls[1].body;
    expect(put).toMatchObject({
      dataPrevista: "2026-11-28",
      dataEnvio: "2026-11-21 10:00:00",
      observacoes: "Entregar em horário comercial",
    });
    expect(put.observacoesInternas).toMatch(
      /^Cliente VIP\n\[Hay\.chat \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC\] Cliente pediu troca do tamanho$/,
    );
    // PUT /pedidos/{id} takes the whole AtualizarPedidoModelRequest: the
    // payment installments and nature of operation go back, not cleared.
    expect(put.pagamento.parcelas).toEqual([
      { dias: null, data: null, valor: 69.93, observacoes: null, formaRecebimento: { id: 2 }, meioPagamento: { id: 5 } },
      { dias: null, data: null, valor: 69.93, observacoes: null, formaRecebimento: { id: 2 }, meioPagamento: { id: 5 } },
      { dias: null, data: null, valor: 69.94, observacoes: null, formaRecebimento: { id: 2 }, meioPagamento: { id: 5 } },
    ]);
    expect(calls[2].body).toEqual([{ descricao: "troca" }]);
    expect(res.data).toMatchObject({ noteSaved: true, markerSaved: true });
  });

  it("sends every updatable field of the order back with the note", async () => {
    const full = order({
      naturezaOperacao: { id: 12, nome: "Venda de mercadoria" },
      pagamento: {
        parcelas: [
          {
            dias: 30,
            data: "2026-12-19",
            valor: 209.8,
            observacoes: "boleto",
            formaRecebimento: { id: 3, nome: "Boleto" },
            meioPagamento: { id: 7, nome: "Banco" },
            transacao: { id: 1 },
          },
        ],
        categoria: { id: 44, descricao: "Vendas" },
      },
      pagamentosIntegrados: [
        { valor: 209.8, tipoPagamento: 15, cnpjIntermediador: "00000000000191", codigoAutorizacao: "A1", codigoBandeira: 1 },
      ],
    });
    const { calls } = mockFetch([
      { path: "/public-api/v3/pedidos/9001", reply: () => full },
      { method: "PUT", path: "/public-api/v3/pedidos/9001", reply: () => ({ status: 204, body: null }) },
    ]);
    await server.call("olisterp_add_order_note", { order_id: "9001", note: "x" }, MARIA);
    const put = calls.find((c) => c.method === "PUT").body;
    expect(put).toEqual({
      dataPrevista: "2026-11-28",
      dataEnvio: "2026-11-21 10:00:00",
      observacoes: "Entregar em horário comercial",
      observacoesInternas: expect.stringMatching(/\] x$/),
      pagamento: {
        parcelas: [
          { dias: 30, data: "2026-12-19", valor: 209.8, observacoes: "boleto", formaRecebimento: { id: 3 }, meioPagamento: { id: 7 } },
        ],
        categoria: { id: 44 },
      },
      pagamentosIntegrados: [
        { valor: 209.8, tipoPagamento: 15, cnpjIntermediador: "00000000000191", codigoAutorizacao: "A1", codigoBandeira: 1 },
      ],
      naturezaOperacao: { id: 12 },
    });
  });

  it("does not write when the order cannot be re-read", async () => {
    const { calls } = mockFetch([
      { path: "/public-api/v3/pedidos/9001", reply: () => ({ status: 404, body: {} }) },
    ]);
    const res = await server.call("olisterp_add_order_note", { order_id: "9001", note: "x" }, MARIA);
    expect(error(res).code).toBe("NOT_FOUND");
    expect(calls.every((c) => c.method === "GET")).toBe(true);
  });

  it("never writes when the order is not the customer's", async () => {
    const { calls } = mockFetch([{ path: "/public-api/v3/pedidos/9001", reply: () => order() }]);
    const res = await server.call(
      "olisterp_add_order_note",
      { order_id: "9001", note: "x" },
      verified({ email: "other@example.com" }),
    );
    expect(error(res).code).toBe("PRECONDITION");
    expect(calls.map((c) => c.method)).toEqual(["GET"]);
  });

  it("reports a saved note when only the marker fails, so the note is not repeated", async () => {
    mockFetch([
      { path: "/public-api/v3/pedidos/9001", reply: () => order() },
      {
        method: "PUT",
        path: "/public-api/v3/pedidos/9001",
        reply: () => ({ status: 204, body: null }),
      },
      {
        method: "POST",
        path: "/public-api/v3/pedidos/9001/marcadores",
        reply: () => ({ status: 400, body: { mensagem: "Marcador inválido" } }),
      },
    ]);
    const res = await server.call(
      "olisterp_add_order_note",
      { order_id: "9001", note: "x", marker: "??" },
      MARIA,
    );
    expect(res.isError).toBe(false);
    expect(res.data).toMatchObject({ noteSaved: true, markerSaved: false });
    expect(res.data.summary).toMatch(/Do not add the note again/);
  });

  it("starts the notes when the order had none", () => {
    expect(appendNote(null, " hi ", new Date("2026-12-01T10:05:00Z"))).toBe(
      "[Hay.chat 2026-12-01 10:05 UTC] hi",
    );
  });
});
