import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch, verified, NOBODY } = require("./harness");
const { CONTACT } = require("./fixtures");
const { registerCustomerTools } = require("../tools/customers");

const ANA = verified({ email: "ana@example.com" });

let server;
beforeEach(() => {
  process.env.BLING_ACCESS_TOKEN = "tok";
  process.env.BLING_MIN_INTERVAL_MS = "0";
  server = createFakeServer();
  registerCustomerTools(server);
});

function routes(extra = []) {
  return [
    ...extra,
    {
      path: "/contatos",
      reply: ({ query }) =>
        query.get("pesquisa") === "ana@example.com" || query.get("telefone") === "11987654321"
          ? { data: [{ id: 501 }] }
          : { data: [] },
    },
    { path: "/contatos/501", reply: () => ({ data: CONTACT }) },
    { method: "PATCH", path: "/contatos/501", reply: () => ({ status: 200, body: { data: { id: 501 } } }) },
  ];
}

describe("bling_get_customer", () => {
  it("returns the verified customer's record with only the end of the CPF", async () => {
    mockFetch(routes());
    const res = await server.call("bling_get_customer", {}, ANA);
    expect(res.data.customer).toEqual({
      customer_id: 501,
      name: "Ana Souza",
      personType: "individual",
      documentEnding: "8909",
      email: "ana@example.com",
      phone: "(11) 3333-4444",
      mobile: "(11) 98765-4321",
      address: {
        street: "Rua das Flores",
        number: "123",
        complement: "apto 42",
        district: "Centro",
        city: "São Paulo",
        state: "SP",
        zip: "01310-100",
      },
      status: "active",
    });
    expect(res.text).not.toContain("123.456.789");
  });

  it("finds the verified customer by phone when that is all core has", async () => {
    mockFetch(routes());
    const res = await server.call("bling_get_customer", {}, verified({ phone: "+55 11 98765-4321" }));
    expect(res.data.customer.customer_id).toBe(501);
  });

  it("refuses an unverified caller and another customer's id", async () => {
    mockFetch(routes());
    expect((await server.call("bling_get_customer", { email: "ana@example.com" }, NOBODY)).data.code).toBe("PRECONDITION");
    const other = await server.call("bling_get_customer", { customer_id: "501" }, verified({ email: "eve@example.com" }));
    expect(other.data.code).toBe("NOT_FOUND");
  });
});

describe("bling_update_customer_contact", () => {
  it("updates the mobile and merges a partial address into the whole main address", async () => {
    const { calls } = mockFetch(routes());
    const res = await server.call(
      "bling_update_customer_contact",
      { new_mobile: "(11) 91111-2222", new_address: { number: "200", zip: "01311000", state: "sp" } },
      ANA,
    );
    expect(res.isError).toBe(false);
    const patch = calls.find((c) => c.method === "PATCH");
    expect(patch.body).toEqual({
      celular: "(11) 91111-2222",
      endereco: {
        geral: {
          endereco: "Rua das Flores",
          numero: "200",
          complemento: "apto 42",
          bairro: "Centro",
          municipio: "São Paulo",
          uf: "SP",
          cep: "01311-000",
        },
      },
    });
    expect(res.data.customer.address.number).toBe("200");
    expect(res.data.summary).toMatch(/Updated the mobile, address .* Orders already placed keep their delivery address/);
  });

  it("validates before writing", async () => {
    const { calls } = mockFetch(routes());
    const badZip = await server.call("bling_update_customer_contact", { new_address: { zip: "123" } }, ANA);
    expect(badZip.data.code).toBe("BAD_INPUT");
    const noDdd = await server.call("bling_update_customer_contact", { new_phone: "3333-4444" }, ANA);
    expect(noDdd.data.code).toBe("BAD_INPUT");
    const nothing = await server.call("bling_update_customer_contact", {}, ANA);
    expect(nothing.data.code).toBe("BAD_INPUT");
    expect(calls.some((c) => c.method === "PATCH")).toBe(false);
  });

  it("never writes to a record that is not the verified customer's", async () => {
    const { calls } = mockFetch(routes());
    const res = await server.call(
      "bling_update_customer_contact",
      { customer_id: 501, new_phone: "(11) 3333-0000" },
      verified({ email: "eve@example.com" }),
    );
    expect(res.data.code).toBe("NOT_FOUND");
    expect(calls.some((c) => c.method === "PATCH")).toBe(false);
  });

  it("relays Bling's validation message", async () => {
    mockFetch(
      routes([
        {
          method: "PATCH",
          path: "/contatos/501",
          reply: () => ({
            status: 400,
            body: { error: { type: "VALIDATION_ERROR", message: "Não foi possível salvar o contato", fields: [{ msg: "CEP inválido", element: "cep" }] } },
          }),
        },
      ]),
    );
    const res = await server.call("bling_update_customer_contact", { new_phone: "(11) 3333-0000" }, ANA);
    expect(res.data.code).toBe("BAD_INPUT");
    expect(res.data.message).toBe("Bling refused: Não foi possível salvar o contato — CEP inválido");
  });
});
