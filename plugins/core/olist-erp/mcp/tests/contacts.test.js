import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch, verified, NOBODY, STAFF } = require("./harness");
const { registerContactTools } = require("../tools/contacts");
const { contact, list } = require("./fixtures");

let server;
beforeEach(() => {
  process.env.OLIST_ERP_ACCESS_TOKEN = "tok";
  server = createFakeServer();
  registerContactTools(server);
});

const error = (res) => JSON.parse(res.text);
const MARIA = verified({ email: "maria@example.com" });
const requests = (calls) =>
  calls.map((c) => `${c.method} ${c.path}${c.query.size ? `?${c.query}` : ""}`);

describe("olisterp_find_contact", () => {
  it("returns the verified customer's registration with the CPF masked", async () => {
    const { calls } = mockFetch([
      { path: "/public-api/v3/contatos", reply: () => list([contact()]) },
    ]);
    const res = await server.call("olisterp_find_contact", {}, MARIA);
    expect(requests(calls)).toEqual([
      "GET /public-api/v3/contatos?email=maria%40example.com&limit=10",
    ]);
    expect(res.data.contacts[0]).toMatchObject({
      contact_id: 501,
      name: "Maria Souza",
      document: "***.***.789-09",
      email: "maria@example.com",
      mobile: "(11) 99999-0000",
      address: { city: "São Paulo", state: "SP", postalCode: "01001-000" },
    });
    expect(res.text).not.toMatch(/123\.456/);
  });

  it("falls back to the mobile phone, sending its digits", async () => {
    const { calls } = mockFetch([
      {
        path: "/public-api/v3/contatos",
        reply: ({ query }) => (query.get("celular") ? list([contact()]) : list([])),
      },
    ]);
    const res = await server.call(
      "olisterp_find_contact",
      {},
      verified({ email: "maria@example.com", phone: "+55 (11) 99999-0000" }),
    );
    expect(requests(calls)[1]).toBe("GET /public-api/v3/contatos?celular=5511999990000&limit=10");
    expect(res.isError).toBe(false);
  });

  it("does not return a contact whose email and phone are not the customer's", async () => {
    mockFetch([
      {
        path: "/public-api/v3/contatos",
        reply: () =>
          list([contact({ email: "other@example.com", celular: "21988887777", telefone: null })]),
      },
    ]);
    const res = await server.call("olisterp_find_contact", { document: "12345678909" }, MARIA);
    expect(error(res).code).toBe("NOT_FOUND");
  });

  it("refuses an unverified customer", async () => {
    const res = await server.call("olisterp_find_contact", { email: "maria@example.com" }, NOBODY);
    expect(error(res).code).toBe("PRECONDITION");
  });

  it("skips deleted contacts", async () => {
    mockFetch([
      { path: "/public-api/v3/contatos", reply: () => list([contact({ situacao: "E" })]) },
    ]);
    const res = await server.call("olisterp_find_contact", { email: "maria@example.com" }, STAFF);
    expect(error(res).code).toBe("NOT_FOUND");
  });
});

describe("olisterp_update_contact", () => {
  it("re-reads the contact and sends only the changes, with the whole merged address", async () => {
    const { calls } = mockFetch([
      { path: "/public-api/v3/contatos", reply: () => list([contact()]) },
      { path: "/public-api/v3/contatos/501", reply: () => contact() },
      {
        method: "PUT",
        path: "/public-api/v3/contatos/501",
        reply: () => ({ status: 204, body: null }),
      },
    ]);
    const res = await server.call(
      "olisterp_update_contact",
      { new_mobile: "(11) 98888-1111", number: "200", postal_code: "01310-100", state: "sp" },
      MARIA,
    );
    expect(requests(calls)).toEqual([
      "GET /public-api/v3/contatos?email=maria%40example.com&limit=10",
      "GET /public-api/v3/contatos/501",
      "PUT /public-api/v3/contatos/501",
    ]);
    expect(calls[2].body).toEqual({
      nome: "Maria Souza",
      codigo: "C-501",
      tipoPessoa: "F",
      cpfCnpj: "123.456.789-09",
      telefone: "(11) 3333-0000",
      email: "maria@example.com",
      situacao: "B",
      celular: "(11) 98888-1111",
      endereco: {
        endereco: "Rua das Flores",
        numero: "200",
        complemento: "apto 12",
        bairro: "Centro",
        municipio: "São Paulo",
        cep: "01310-100",
        uf: "SP",
        pais: "Brasil",
      },
    });
    expect(res.data.updated).toEqual(["mobile", "address"]);
    expect(res.data.summary).toMatch(/Orders already placed keep their original delivery address/);
  });

  it("sends the full current record back, so tax fields are not wiped", async () => {
    const full = contact({
      inscricaoEstadual: "123456789",
      emailNfe: "nfe@example.com",
      enderecoCobranca: { endereco: "Av. Paulista", numero: "1000", uf: "SP" },
      dataNascimento: "1990-05-01",
      observacoes: "VIP",
      vendedor: { id: 9, nome: "João" },
      tipos: [{ id: 1, descricao: "Cliente" }],
      contatos: [{ id: 77, nome: "Financeiro", telefone: "1130000000", ramal: "2", email: "fin@example.com", setor: "Financeiro" }],
      id: 501,
      dataCriacao: "2025-01-01",
      statusCrm: "C",
    });
    const { calls } = mockFetch([
      { path: "/public-api/v3/contatos", reply: () => list([full]) },
      { path: "/public-api/v3/contatos/501", reply: () => full },
      { method: "PUT", path: "/public-api/v3/contatos/501", reply: () => ({ status: 204, body: null }) },
    ]);
    await server.call("olisterp_update_contact", { new_email: "maria.nova@example.com" }, MARIA);
    const put = calls.find((c) => c.method === "PUT").body;
    expect(put).toMatchObject({
      email: "maria.nova@example.com",
      cpfCnpj: "123.456.789-09",
      inscricaoEstadual: "123456789",
      emailNfe: "nfe@example.com",
      enderecoCobranca: { endereco: "Av. Paulista", numero: "1000", uf: "SP" },
      endereco: full.endereco,
      dataNascimento: "1990-05-01",
      observacoes: "VIP",
      vendedor: { id: 9 },
      tipos: [1],
      contatos: [{ nome: "Financeiro", telefone: "1130000000", ramal: "2", email: "fin@example.com", setor: "Financeiro" }],
    });
    // Response-only fields are not sent.
    expect(put).not.toHaveProperty("id");
    expect(put).not.toHaveProperty("dataCriacao");
    expect(put).not.toHaveProperty("statusCrm");
  });

  it("does not write when the contact cannot be re-read", async () => {
    const { calls } = mockFetch([
      { path: "/public-api/v3/contatos", reply: () => list([contact()]) },
      { path: "/public-api/v3/contatos/501", reply: () => ({ status: 404, body: {} }) },
    ]);
    const res = await server.call("olisterp_update_contact", { new_phone: "1133334444" }, MARIA);
    expect(error(res).code).toBe("NOT_FOUND");
    expect(calls.every((c) => c.method === "GET")).toBe(true);
  });

  it("validates the new details before calling Olist", async () => {
    const { calls } = mockFetch([]);
    for (const args of [
      { new_email: "not-an-email" },
      { new_mobile: "9999-0000" },
      { postal_code: "123" },
      { state: "São Paulo" },
      {},
    ]) {
      const res = await server.call("olisterp_update_contact", args, MARIA);
      expect(error(res).code).toBe("BAD_INPUT");
    }
    expect(calls).toHaveLength(0);
  });

  it("never writes someone else's contact", async () => {
    const { calls } = mockFetch([
      {
        path: "/public-api/v3/contatos",
        reply: () => list([contact({ email: "other@example.com", celular: null, telefone: null })]),
      },
    ]);
    const res = await server.call(
      "olisterp_update_contact",
      { document: "12345678909", new_email: "new@example.com" },
      MARIA,
    );
    expect(error(res).code).toBe("NOT_FOUND");
    expect(calls.every((c) => c.method === "GET")).toBe(true);
  });

  it("asks which registration to change when there are several", async () => {
    const { calls } = mockFetch([
      { path: "/public-api/v3/contatos", reply: () => list([contact(), contact({ id: 502 })]) },
    ]);
    const res = await server.call("olisterp_update_contact", { new_phone: "1133334444" }, MARIA);
    expect(error(res).code).toBe("BAD_INPUT");
    expect(error(res).details.matches.map((m) => m.contact_id)).toEqual([501, 502]);
    expect(calls.every((c) => c.method === "GET")).toBe(true);
  });

  it("reports OUTCOME_UNKNOWN when Olist fails mid-update", async () => {
    mockFetch([
      { path: "/public-api/v3/contatos", reply: () => list([contact()]) },
      { path: "/public-api/v3/contatos/501", reply: () => contact() },
      {
        method: "PUT",
        path: "/public-api/v3/contatos/501",
        reply: () => ({ status: 502, body: null }),
      },
    ]);
    const res = await server.call(
      "olisterp_update_contact",
      { new_email: "new@example.com" },
      MARIA,
    );
    expect(error(res).code).toBe("OUTCOME_UNKNOWN");
  });
});
