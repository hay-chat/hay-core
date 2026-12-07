import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch, fault, verified, resetOmie, NOBODY, STAFF } = require("./harness");
const { registerCustomerTools } = require("../tools/customers");
const { client, clientList } = require("./fixtures");

let server;
beforeEach(() => {
  resetOmie();
  server = createFakeServer();
  registerCustomerTools(server);
});

const error = (res) => JSON.parse(res.text);
const MARIA = verified({ email: "maria@example.com" });

describe("omie_find_customer", () => {
  it("finds the verified customer by CPF, sent with Omie's mask, and masks it back", async () => {
    const { calls } = mockFetch([
      { service: "geral/clientes", call: "ListarClientes", reply: () => clientList([client()]) },
    ]);
    const res = await server.call("omie_find_customer", { document: "12345678909" }, MARIA);
    expect(calls[0].param.clientesFiltro).toEqual({ cnpj_cpf: "123.456.789-09" });
    expect(res.data.customers[0]).toMatchObject({
      customer_id: 3792227,
      name: "Maria Souza",
      document: "***.***.789-09",
      emails: ["maria@example.com"],
      phones: ["(11) 99999-0000"],
      address: { city: "SAO PAULO (SP)", state: "SP" },
    });
    expect(res.data.summary).toMatch(/Found the customer's registration: Maria Souza/);
    expect(res.text).not.toMatch(/123\.456/);
  });

  it("finds the verified customer by email by scanning the newest customers", async () => {
    const { calls } = mockFetch([
      {
        service: "geral/clientes",
        call: "ListarClientes",
        reply: ({ param }) =>
          param.pagina === 1
            ? clientList([client({ codigo_cliente_omie: 1, email: "other@example.com", telefone1_numero: "" })], {
                total_de_paginas: 2,
              })
            : clientList([client({ email: "Financeiro@x.com; MARIA@example.com" })], { pagina: 2, total_de_paginas: 2 }),
      },
    ]);
    const res = await server.call("omie_find_customer", {}, MARIA);
    expect(calls.map((c) => [c.param.pagina, c.param.ordem_decrescente])).toEqual([
      [1, "S"],
      [2, "S"],
    ]);
    expect(res.data.customers.map((c) => c.customer_id)).toEqual([3792227]);
  });

  it("never returns a record whose email and phone are not the verified customer's", async () => {
    mockFetch([
      {
        service: "geral/clientes",
        call: "ListarClientes",
        reply: () => clientList([client({ email: "other@example.com", telefone1_numero: "88887777" })]),
      },
    ]);
    const res = await server.call("omie_find_customer", { document: "123.456.789-09" }, MARIA);
    expect(error(res).code).toBe("NOT_FOUND");
    expect(error(res).message).toMatch(/CPF or CNPJ/);
  });

  it("refuses an unverified caller and someone else's email", async () => {
    const { calls } = mockFetch([]);
    expect(error(await server.call("omie_find_customer", { email: "maria@example.com" }, NOBODY)).code).toBe(
      "PRECONDITION",
    );
    expect(error(await server.call("omie_find_customer", { email: "x@example.com" }, MARIA)).code).toBe(
      "PRECONDITION",
    );
    expect(calls).toHaveLength(0);
  });

  it("rejects a malformed CPF before calling Omie", async () => {
    const { calls } = mockFetch([]);
    const res = await server.call("omie_find_customer", { document: "123" }, STAFF);
    expect(error(res).code).toBe("BAD_INPUT");
    expect(calls).toHaveLength(0);
  });

  it("answers NOT_FOUND when Omie has no such customer, skipping inactive ones", async () => {
    mockFetch([
      { service: "geral/clientes", call: "ListarClientes", reply: () => clientList([client({ inativo: "S" })]) },
    ]);
    const res = await server.call("omie_find_customer", { document: "12345678909" }, STAFF);
    expect(error(res).code).toBe("NOT_FOUND");
  });

  it("reports wrong keys as AUTH_FAILED", async () => {
    mockFetch([
      {
        service: "geral/clientes",
        call: "ListarClientes",
        reply: () => ({ status: 500, body: fault("A chave de acesso não está preenchida ou não é válida!") }),
      },
    ]);
    const res = await server.call("omie_find_customer", { document: "12345678909" }, STAFF);
    expect(error(res).code).toBe("AUTH_FAILED");
  });
});
