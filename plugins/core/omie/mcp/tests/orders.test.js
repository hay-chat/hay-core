import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch, verified, resetOmie, requests, NOBODY, STAFF } = require("./harness");
const { registerOrderTools } = require("../tools/orders");
const { client, clientList, order, orderList, stages } = require("./fixtures");

let server;
beforeEach(() => {
  resetOmie();
  server = createFakeServer();
  registerOrderTools(server);
});

const error = (res) => JSON.parse(res.text);
const MARIA = verified({ email: "maria@example.com" });
const withId = (id, numero, info = {}) =>
  order({ cabecalho: { codigo_pedido: id, numero_pedido: String(numero) }, infoCadastro: info });

describe("omie_list_customer_orders", () => {
  it("lists the verified customer's orders newest first, reading the last page", async () => {
    const { calls } = mockFetch([
      { service: "geral/clientes", call: "ListarClientes", reply: () => clientList([client()]) },
      { service: "produtos/etapafat", call: "ListarEtapasFaturamento", reply: () => stages() },
      {
        service: "produtos/pedido",
        call: "ListarPedidos",
        reply: ({ param }) =>
          param.pagina === 1
            ? orderList([withId(1, 1001)], { total_de_paginas: 2 })
            : orderList(
                [withId(2, 1002, { faturado: "S", dFat: "03/12/2026" }), withId(3, 1003, { cancelado: "S" })],
                { pagina: 2, total_de_paginas: 2 },
              ),
      },
    ]);
    const res = await server.call("omie_list_customer_orders", { document: "12345678909" }, MARIA);
    const pedidos = calls.filter((c) => c.call === "ListarPedidos");
    expect(pedidos.map((c) => [c.param.pagina, c.param.filtrar_por_cliente])).toEqual([
      [1, 3792227],
      [2, 3792227],
    ]);
    expect(res.data.orders.map((o) => [o.number, o.status])).toEqual([
      ["1003", "cancelled"],
      ["1002", "invoiced"],
      ["1001", "open"],
    ]);
    expect(res.data.orders[2]).toMatchObject({ step: "Separar Estoque", total: 935, trackingCode: "BR123456789BR" });
    expect(res.data.summary).toMatch(/Found 3 orders\. Most recent: order 1003, Cancelado/);
  });

  it("never lists another customer's order, whatever Omie returns", async () => {
    mockFetch([
      { service: "geral/clientes", call: "ListarClientes", reply: () => clientList([client()]) },
      { service: "produtos/etapafat", call: "ListarEtapasFaturamento", reply: () => stages() },
      {
        service: "produtos/pedido",
        call: "ListarPedidos",
        reply: () =>
          orderList([
            withId(1, 1001),
            order({ cabecalho: { codigo_pedido: 9, numero_pedido: "9009", codigo_cliente: 5550001 } }),
          ]),
      },
    ]);
    const res = await server.call("omie_list_customer_orders", { document: "12345678909" }, MARIA);
    expect(res.data.orders.map((o) => o.number)).toEqual(["1001"]);
  });

  it("says when the customer has no orders", async () => {
    mockFetch([
      { service: "geral/clientes", call: "ListarClientes", reply: () => clientList([client()]) },
      { service: "produtos/etapafat", call: "ListarEtapasFaturamento", reply: () => stages() },
    ]);
    const res = await server.call("omie_list_customer_orders", { document: "12345678909" }, MARIA);
    expect(error(res).code).toBe("NOT_FOUND");
    expect(error(res).message).toMatch(/no sales orders/);
  });

  it("asks which record when the CNPJ has several, without reading orders", async () => {
    const { calls } = mockFetch([
      {
        service: "geral/clientes",
        call: "ListarClientes",
        reply: () =>
          clientList([
            client({ cnpj_cpf: "12.345.678/0001-90" }),
            client({ codigo_cliente_omie: 2, cnpj_cpf: "12.345.678/0001-90", razao_social: "Filial" }),
          ]),
      },
    ]);
    const res = await server.call("omie_list_customer_orders", { document: "12345678000190" }, STAFF);
    expect(error(res).code).toBe("BAD_INPUT");
    expect(error(res).details.matches.map((m) => m.customer_id)).toEqual([3792227, 2]);
    expect(requests(calls)).toEqual(["geral/clientes ListarClientes"]);
  });

  it("refuses an unverified caller", async () => {
    mockFetch([]);
    const res = await server.call("omie_list_customer_orders", { document: "12345678909" }, NOBODY);
    expect(error(res).code).toBe("PRECONDITION");
  });
});

describe("omie_get_order", () => {
  it("gets an order by number for a shopper whose email matches the customer", async () => {
    const { calls } = mockFetch([
      {
        service: "produtos/pedido",
        call: "ListarPedidos",
        reply: () => orderList([order()]),
      },
      { service: "geral/clientes", call: "ConsultarCliente", reply: () => client() },
      { service: "produtos/etapafat", call: "ListarEtapasFaturamento", reply: () => stages() },
    ]);
    const res = await server.call("omie_get_order", { reference: "#1042", email: "Maria@Example.com" }, NOBODY);
    expect(calls[0].param).toMatchObject({ numero_pedido_de: 1042, numero_pedido_ate: 1042 });
    expect(calls[1].param).toEqual({ codigo_cliente_omie: 3792227 });
    expect(res.data).toMatchObject({
      number: "1042",
      status: "open",
      step: "Separar Estoque",
      customerOrderNumber: "LOJA-77",
      totals: { goods: 900, shipping: 35, total: 935, currency: "BRL" },
      items: [{ code: "CAD-001", quantity: 2, unitPrice: 450, total: 900 }],
      installments: [{ number: 1, amount: 935, dueDate: "10/12/2026", method: "Boleto" }],
      shipping: { trackingCode: "BR123456789BR" },
    });
    expect(res.data.summary).toBe(
      "Order 1042: Separar Estoque, placed 01/12/2026, total R$ 935.00, tracking code BR123456789BR.",
    );
  });

  it("gets an order by order_id with ConsultarPedido and points to the invoice once billed", async () => {
    const { calls } = mockFetch([
      {
        service: "produtos/pedido",
        call: "ConsultarPedido",
        reply: () => ({ pedido_venda_produto: order({ infoCadastro: { faturado: "S", dFat: "03/12/2026" } }) }),
      },
      { service: "geral/clientes", call: "ConsultarCliente", reply: () => client() },
      { service: "produtos/etapafat", call: "ListarEtapasFaturamento", reply: () => stages() },
    ]);
    const res = await server.call("omie_get_order", { order_id: "25953530" }, MARIA);
    expect(calls[0].param).toEqual({ codigo_pedido: 25953530 });
    expect(res.data.status).toBe("invoiced");
    expect(res.data.next).toMatch(/omie_get_invoice/);
  });

  it("asks for the email or phone when the shopper is not verified", async () => {
    mockFetch([
      { service: "produtos/pedido", call: "ListarPedidos", reply: () => orderList([order()]) },
      { service: "geral/clientes", call: "ConsultarCliente", reply: () => client() },
    ]);
    const res = await server.call("omie_get_order", { reference: "1042" }, NOBODY);
    expect(error(res).code).toBe("PRECONDITION");
    expect(error(res).details.reason).toBe("IDENTITY_REQUIRED");
  });

  it("shares nothing when the email does not match", async () => {
    mockFetch([
      { service: "produtos/pedido", call: "ListarPedidos", reply: () => orderList([order()]) },
      { service: "geral/clientes", call: "ConsultarCliente", reply: () => client() },
    ]);
    const res = await server.call("omie_get_order", { reference: "1042", email: "x@example.com" }, NOBODY);
    expect(error(res).code).toBe("PRECONDITION");
    expect(res.text).not.toMatch(/Maria|1042,|BR123/);
  });

  it("answers NOT_FOUND for an unknown number, and BAD_INPUT without digits", async () => {
    mockFetch([]);
    expect(error(await server.call("omie_get_order", { reference: "9999" }, STAFF)).code).toBe("NOT_FOUND");
    expect(error(await server.call("omie_get_order", { reference: "abc" }, STAFF)).code).toBe("BAD_INPUT");
  });

  it("still answers with the stage code when stage names cannot be read", async () => {
    mockFetch([
      { service: "produtos/pedido", call: "ListarPedidos", reply: () => orderList([order()]) },
      { service: "geral/clientes", call: "ConsultarCliente", reply: () => client() },
      {
        service: "produtos/etapafat",
        call: "ListarEtapasFaturamento",
        reply: () => ({ status: 429, body: null }),
      },
    ]);
    const res = await server.call("omie_get_order", { reference: "1042" }, STAFF);
    expect(res.data.step).toBe("Etapa 20");
  }, 10000);
});
