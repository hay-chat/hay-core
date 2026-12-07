import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch, verified, NOBODY } = require("./harness");
const F = require("./fixtures");
const { registerSaleTools } = require("../tools/sales");

const ANA = verified({ email: "ana@example.com" });
const EVE = verified({ email: "eva@example.com" });

let server;
beforeEach(() => {
  process.env.CONTA_AZUL_ACCESS_TOKEN = "tok";
  process.env.CONTA_AZUL_MIN_INTERVAL_MS = "0";
  server = createFakeServer();
  registerSaleTools(server);
});

function routes(extra = []) {
  return [
    ...extra,
    {
      path: "/v1/pessoas",
      reply: ({ query }) => (query.get("emails") === "ana@example.com" ? { items: [{ id: F.PERSON_ID }] } : { items: [] }),
    },
    { path: `/v1/pessoas/${F.PERSON_ID}`, reply: () => F.PERSON },
    {
      path: "/v1/venda/busca",
      reply: ({ query }) => {
        if (query.getAll("numeros").includes("1042")) return { itens: [F.SALE_SUMMARY], total_itens: 1 };
        if (query.getAll("ids_clientes").includes(F.PERSON_ID)) {
          return {
            itens: [
              F.SALE_SUMMARY,
              { ...F.SALE_SUMMARY, id: "s-2", numero: 1001, data: "2026-09-01", total: 80, situacao: { nome: "CANCELADO", descricao: "Cancelado" } },
              { ...F.SALE_SUMMARY, id: "s-x", numero: 999, cliente: { id: F.OTHER_ID } },
            ],
            total_itens: 3,
          };
        }
        return { itens: [], total_itens: 0 };
      },
    },
    { path: `/v1/venda/${F.SALE_ID}`, reply: () => F.SALE },
    { path: `/v1/venda/${F.SALE_ID}/itens`, reply: () => F.SALE_ITEMS },
    {
      path: "/v1/financeiro/parcelas",
      reply: ({ query }) => (query.get("id_evento") === F.EVENT_ID ? [F.INSTALLMENT_OPEN, F.INSTALLMENT_PAID] : []),
    },
  ];
}

describe("conta_azul_list_customer_sales", () => {
  it("lists the verified customer's sales newest first, filtered to that customer", async () => {
    const { calls } = mockFetch(routes());
    const res = await server.call("conta_azul_list_customer_sales", {}, ANA);
    expect(res.isError).toBe(false);
    const search = calls.find((c) => c.path === "/v1/venda/busca");
    expect(search.query.getAll("ids_clientes")).toEqual([F.PERSON_ID]);
    expect(search.query.get("campo_ordenado_descendente")).toBe("DATA");
    expect(res.data.sales.map((s) => s.number)).toEqual([1042, 1001]);
    expect(res.data.sales[0]).toEqual({
      sale_id: F.SALE_ID,
      number: 1042,
      date: "2026-11-20",
      total: 450.5,
      currency: "BRL",
      status: "approved",
      statusText: "Aprovado",
      type: "SALE",
      origin: "API",
    });
    expect(res.data.summary).toBe("Sale 1042 of 2026-11-20: R$ 450,50, approved | Sale 1001 of 2026-09-01: R$ 80,00, cancelled");
  });

  it("filters by status", async () => {
    mockFetch(routes());
    const res = await server.call("conta_azul_list_customer_sales", { status: "cancelled" }, ANA);
    expect(res.data.sales.map((s) => s.number)).toEqual([1001]);
  });

  it("says so when there are no sales", async () => {
    mockFetch([{ path: "/v1/venda/busca", reply: () => ({ itens: [] }) }, ...routes()]);
    const res = await server.call("conta_azul_list_customer_sales", {}, ANA);
    expect(res.data.sales).toEqual([]);
    expect(res.data.summary).toBe("No sales found for Ana Souza in Conta Azul.");
  });

  it("refuses an unverified caller before any request", async () => {
    const { calls } = mockFetch(routes());
    const res = await server.call("conta_azul_list_customer_sales", { email: "ana@example.com" }, NOBODY);
    expect(res.data.code).toBe("PRECONDITION");
    expect(calls).toEqual([]);
  });

  it("maps a rate limit to RATE_LIMITED", async () => {
    mockFetch([
      {
        path: "/v1/venda/busca",
        reply: () => ({ status: 429, body: { error: "too_many_requests" }, headers: { "retry-after": "60" } }),
      },
      ...routes(),
    ]);
    const res = await server.call("conta_azul_list_customer_sales", {}, ANA);
    expect(res.data).toMatchObject({ code: "RATE_LIMITED", retryable: true });
  });
});

describe("conta_azul_get_sale", () => {
  it("opens a sale by number with items and installments, and the open boleto link", async () => {
    const { calls } = mockFetch(routes());
    const res = await server.call("conta_azul_get_sale", { number: "venda #1042" }, ANA);
    expect(res.isError).toBe(false);
    expect(calls.map((c) => c.path)).toEqual([
      "/v1/venda/busca",
      `/v1/venda/${F.SALE_ID}`,
      `/v1/pessoas/${F.PERSON_ID}`,
      `/v1/venda/${F.SALE_ID}/itens`,
      "/v1/financeiro/parcelas",
    ]);
    const sale = res.data.sale;
    expect(sale).toMatchObject({
      sale_id: F.SALE_ID,
      number: 1042,
      status: "approved",
      customer: "Ana Souza",
      seller: "Carlos",
      totals: { gross: 470.5, discount: 20, shipping: 0, net: 450.5, currency: "BRL" },
      paymentMethod: "boleto_bancario",
    });
    expect(sale.items).toEqual([
      { name: "Consultoria (hora)", type: "servico", quantity: 3, unitPrice: 150 },
      { name: "Cabo HDMI", type: "produto", quantity: 1, unitPrice: 20.5 },
    ]);
    expect(res.text).not.toMatch(/"custo"|"cost"/);
    expect(sale.installments[1]).toMatchObject({
      installment_id: "p-1",
      status: "open",
      unpaid: 225.25,
      payment: { type: "boleto", url: "https://pagamento.contaazul.example/boleto/c-1", status: "registrado" },
    });
    expect(sale.installments[0]).toMatchObject({ installment_id: "p-0", status: "paid" });
    expect(sale.installments[0].payment).toBeUndefined();
    expect(res.data.summary).toMatch(/^Sale 1042 of 2026-11-20: R\$ 450,50, approved\. /);
    expect(res.data.summary).toMatch(/boleto link available/);
  });

  it("never opens a sale for a CPF alone, and checks a CPF given with a matching email", async () => {
    const { calls } = mockFetch(routes());
    const cpfOnly = await server.call("conta_azul_get_sale", { number: 1042, document: "123.456.789-09" }, NOBODY);
    expect(cpfOnly.data.code).toBe("PRECONDITION");
    expect(cpfOnly.data.details.reason).toBe("IDENTITY_REQUIRED");
    expect(cpfOnly.text).not.toContain("Ana");
    expect(cpfOnly.text).not.toContain("boleto");
    expect(calls.some((c) => c.path.endsWith("/itens"))).toBe(false);

    const withEmail = await server.call(
      "conta_azul_get_sale",
      { number: 1042, email: "ana@example.com", document: "123.456.789-09" },
      NOBODY,
    );
    expect(withEmail.data.sale.number).toBe(1042);

    const wrongCpf = await server.call(
      "conta_azul_get_sale",
      { number: 1042, email: "ana@example.com", document: "987.654.321-00" },
      NOBODY,
    );
    expect(wrongCpf.data.details.reason).toBe("IDENTITY_MISMATCH");
    expect(wrongCpf.text).not.toContain("Ana");
  });

  it("asks an unverified shopper for an identifier and refuses a wrong one, without leaking the sale", async () => {
    const { calls } = mockFetch(routes());
    const none = await server.call("conta_azul_get_sale", { number: 1042 }, NOBODY);
    expect(none.data.code).toBe("PRECONDITION");
    expect(none.data.details.reason).toBe("IDENTITY_REQUIRED");
    const wrong = await server.call("conta_azul_get_sale", { number: 1042, email: "eva@example.com" }, NOBODY);
    expect(wrong.data.details.reason).toBe("IDENTITY_MISMATCH");
    const otherCustomer = await server.call("conta_azul_get_sale", { number: 1042 }, EVE);
    expect(otherCustomer.data.code).toBe("PRECONDITION");
    for (const res of [none, wrong, otherCustomer]) expect(res.text).not.toContain("Ana");
    expect(calls.some((c) => c.path.endsWith("/itens"))).toBe(false);
  });

  it("returns NOT_FOUND with a next step for an unknown number", async () => {
    mockFetch(routes());
    const res = await server.call("conta_azul_get_sale", { number: "77" }, ANA);
    expect(res.data.code).toBe("NOT_FOUND");
    expect(res.data.message).toMatch(/conta_azul_list_customer_sales/);
  });

  it("opens a sale by id and maps 404 to NOT_FOUND", async () => {
    mockFetch(routes());
    expect((await server.call("conta_azul_get_sale", { sale_id: F.SALE_ID }, ANA)).data.sale.number).toBe(1042);
    expect((await server.call("conta_azul_get_sale", { sale_id: "nope" }, ANA)).data.code).toBe("NOT_FOUND");
  });

  it("asks staff to pick when two sales share a number", async () => {
    mockFetch([
      { path: "/v1/venda/busca", reply: () => ({ itens: [F.SALE_SUMMARY, { ...F.SALE_SUMMARY, id: "s-9", data: "2025-01-02" }] }) },
      ...routes(),
    ]);
    const res = await server.call("conta_azul_get_sale", { number: 1042 });
    expect(res.data.code).toBe("PRECONDITION");
    expect(res.data.details.matches).toHaveLength(2);
  });

  it("opens the caller's own sale among several with the number, and reveals only a count otherwise", async () => {
    const OTHER_SALE = { ...F.SALE, cliente: { uuid: F.OTHER_ID }, venda: { ...F.SALE.venda, id: "s-9", id_cliente: F.OTHER_ID } };
    mockFetch([
      { path: "/v1/venda/busca", reply: () => ({ itens: [{ ...F.SALE_SUMMARY, id: "s-9", total: 999 }, F.SALE_SUMMARY] }) },
      { path: "/v1/venda/s-9", reply: () => OTHER_SALE },
      { path: `/v1/pessoas/${F.OTHER_ID}`, reply: () => F.OTHER_PERSON },
      ...routes(),
    ]);
    const mine = await server.call("conta_azul_get_sale", { number: 1042 }, ANA);
    expect(mine.data.sale.sale_id).toBe(F.SALE_ID);

    const stranger = await server.call("conta_azul_get_sale", { number: 1042, email: "nobody@example.com" }, NOBODY);
    expect(stranger.data.code).toBe("PRECONDITION");
    expect(stranger.data.details).toEqual({ reason: "IDENTITY_MISMATCH", count: 2 });
    expect(stranger.text).not.toContain("s-9");
    expect(stranger.text).not.toContain(F.SALE_ID);
    expect(stranger.text).not.toContain("999");
  });

  it("needs a sale number or id", async () => {
    mockFetch(routes());
    expect((await server.call("conta_azul_get_sale", {}, ANA)).data.code).toBe("BAD_INPUT");
  });

  it("maps a 403 to SCOPE_MISSING with what the business must do", async () => {
    mockFetch([{ path: "/v1/venda/busca", reply: () => ({ status: 403, body: { error: "Forbidden" } }) }]);
    const res = await server.call("conta_azul_get_sale", { number: 1042 }, ANA);
    expect(res.data.code).toBe("SCOPE_MISSING");
    expect(res.data.message).toMatch(/administrator user/);
  });
});
