import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
require("./fixtures");
const { createFakeServer, mockFetch, verified, NOBODY } = require("./harness");
const { registerCustomerTools, maskDocument } = require("../tools/customers");

function server() {
  const s = createFakeServer();
  registerCustomerTools(s);
  return s;
}

const CUSTOMER = {
  aceita_newsletter: true,
  cpf: "37363337144",
  email: "joao@example.com",
  enderecos: [
    { bairro: "Freg. do Ó", cep: "02960030", cidade: "São Paulo", complemento: "Apto 32", endereco: "Rua das Flores", estado: "SP", numero: "123", principal: true },
  ],
  grupo: { id: 1, nome: "Padrão" },
  id: 52759204,
  nome: "João Exemplo",
  telefone_celular: "11999998888",
  telefone_principal: null,
  tipo: "PF",
};

function orderRow(numero, clienteId = CUSTOMER.id) {
  return {
    numero,
    cliente: `/api/v1/cliente/${clienteId}`,
    situacao: { codigo: "pedido_pago", nome: "Pedido Pago" },
    data_criacao: `2026-10-${String(numero % 28 + 1).padStart(2, "0")}T10:00:00`,
    valor_total: "50.00",
  };
}

function routes({ total = 2, orders = [orderRow(10), orderRow(12)], searchHits = [CUSTOMER] } = {}) {
  const calls = [];
  return {
    calls,
    list: [
      {
        method: "GET",
        path: "/v1/cliente/search",
        reply: ({ query }) => {
          calls.push(query.get("cliente_email"));
          return { meta: { total_count: searchHits.length }, objects: searchHits };
        },
      },
      { method: "GET", path: `/v1/cliente/${CUSTOMER.id}`, reply: () => CUSTOMER },
      {
        method: "GET",
        path: "/v1/pedido/search",
        reply: ({ query }) => {
          const offset = Number(query.get("offset") || 0);
          return { meta: { total_count: total, offset }, objects: orders.slice(offset, offset + 50) };
        },
      },
    ],
  };
}

describe("loja_integrada_find_customer", () => {
  it("finds the verified customer by their own email, with masked CPF and recent orders", async () => {
    const r = routes();
    mockFetch(r.list);
    const res = await server().call("loja_integrada_find_customer", {}, verified({ email: "Joao@Example.com" }));
    expect(res.isError).toBe(false);
    expect(r.calls).toEqual(["joao@example.com"]);
    expect(res.data).toMatchObject({ name: "João Exemplo", document: "***.***.*71-44", group: "Padrão", orderCount: 2 });
    expect(JSON.stringify(res.data)).not.toMatch(/37363337144/);
    expect(res.data.recentOrders.map((o) => o.number)).toEqual([12, 10]);
    expect(res.data.addresses[0]).toMatchObject({ city: "São Paulo", main: true });
  });

  it("refuses an unverified caller", async () => {
    mockFetch(routes().list);
    const res = await server().call("loja_integrada_find_customer", { email: "joao@example.com" }, NOBODY);
    expect(res.error.code).toBe("PRECONDITION");
  });

  it("refuses to look up someone else's email", async () => {
    mockFetch(routes().list);
    const res = await server().call(
      "loja_integrada_find_customer",
      { email: "other@example.com" },
      verified({ email: "joao@example.com" }),
    );
    expect(res.error.code).toBe("PRECONDITION");
  });

  it("ignores partial matches from the search and reports NOT_FOUND", async () => {
    mockFetch(routes({ searchHits: [{ ...CUSTOMER, email: "joao@example.com.br" }] }).list);
    const res = await server().call("loja_integrada_find_customer", { email: "joao@example.com" });
    expect(res.error.code).toBe("NOT_FOUND");
    expect(res.error.message).toMatch(/order number/);
  });

  it("maps throttling to RATE_LIMITED", async () => {
    // A tiny Retry-After keeps the three retries fast.
    let n = 0;
    mockFetch([
      {
        method: "GET",
        path: "/v1/cliente/search",
        reply: () => {
          n += 1;
          return { status: 429, body: { codigo: 633 }, headers: { "Retry-After": "0.001" } };
        },
      },
    ]);
    const res = await server().call("loja_integrada_find_customer", { email: "joao@example.com" });
    expect(res.error.code).toBe("RATE_LIMITED");
    expect(res.error.retryable).toBe(true);
    expect(n).toBe(4);
  });
});

describe("loja_integrada_list_customer_orders", () => {
  it("reads the last page when the customer has more than one page, newest first", async () => {
    const many = Array.from({ length: 60 }, (_, i) => orderRow(i + 1));
    mockFetch(routes({ total: 60, orders: many }).list);
    const res = await server().call("loja_integrada_list_customer_orders", { email: "joao@example.com", limit: 3 });
    expect(res.data.orders.map((o) => o.number)).toEqual([60, 59, 58]);
    expect(res.data.total).toBe(60);
    expect(res.data.more).toMatch(/57 older/);
  });

  it("drops rows of other customers when the search ignores cliente_id", async () => {
    const mixed = [orderRow(10), orderRow(11, 99999), orderRow(12), orderRow(13, 88888)];
    mockFetch(routes({ total: 4, orders: mixed }).list);
    const res = await server().call(
      "loja_integrada_list_customer_orders",
      {},
      verified({ email: "joao@example.com" }),
    );
    expect(res.data.orders.map((o) => o.number)).toEqual([12, 10]);
    expect(res.data.total).toBeNull();
    expect(res.data.more).toBeNull();

    const found = await server().call("loja_integrada_find_customer", {}, verified({ email: "joao@example.com" }));
    expect(found.data.recentOrders.map((o) => o.number)).toEqual([12, 10]);
    expect(found.data.orderCount).toBeNull();
  });

  it("validates the email shape", async () => {
    mockFetch([]);
    const res = await server().call("loja_integrada_list_customer_orders", { email: "not-an-email" });
    expect(res.error.code).toBe("BAD_INPUT");
  });
});

describe("maskDocument", () => {
  it("masks CPF and CNPJ", () => {
    expect(maskDocument("12345678909")).toBe("***.***.*89-09");
    expect(maskDocument("11222333000181")).toBe("**.***.***/0001-81");
    expect(maskDocument(null)).toBeNull();
  });
});
