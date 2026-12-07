import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch, verified, NOBODY } = require("./harness");
const { PERSON, PERSON_ID, OTHER_PERSON, OTHER_ID } = require("./fixtures");
const { registerCustomerTools } = require("../tools/customers");

const ANA = verified({ email: "ana@example.com" });

let server;
beforeEach(() => {
  process.env.CONTA_AZUL_ACCESS_TOKEN = "tok";
  process.env.CONTA_AZUL_MIN_INTERVAL_MS = "0";
  server = createFakeServer();
  registerCustomerTools(server);
});

/** People routes: Ana by email/phone/document, Eva by her document. */
function peopleRoutes(extra = []) {
  return [
    ...extra,
    {
      path: "/v1/pessoas",
      reply: ({ query }) => {
        if (query.get("emails") === "ana@example.com" || query.get("telefones") === "11987654321") {
          return { items: [{ id: PERSON_ID }], totalItems: 1 };
        }
        if (query.get("documentos") === "12345678909") return { items: [{ id: PERSON_ID }], totalItems: 1 };
        if (query.get("documentos") === "98765432100") return { items: [{ id: OTHER_ID }], totalItems: 1 };
        return { items: [], totalItems: 0 };
      },
    },
    { path: `/v1/pessoas/${PERSON_ID}`, reply: () => PERSON },
    { path: `/v1/pessoas/${OTHER_ID}`, reply: () => OTHER_PERSON },
  ];
}

describe("conta_azul_find_customer", () => {
  it("finds the verified customer by their own email, without the full CPF", async () => {
    const { calls } = mockFetch(peopleRoutes());
    const res = await server.call("conta_azul_find_customer", {}, ANA);
    expect(res.isError).toBe(false);
    expect(res.data.customer).toEqual({
      customer_id: PERSON_ID,
      name: "Ana Souza",
      personType: "individual",
      documentEnding: "8909",
      emails: ["ana@example.com", "ana.souza@work.example", "financeiro@example.com"],
      phones: ["(11) 98765-4321", "(11) 3333-4444"],
      city: "São Paulo",
      state: "SP",
      active: true,
    });
    expect(res.data.summary).toBe("Ana Souza (CPF/CNPJ ending 8909).");
    expect(res.text).not.toContain("123.456.789");
    expect(calls[0].init.headers.Authorization).toBe("Bearer tok");
  });

  it("finds the verified customer by phone when that is all core has", async () => {
    mockFetch(peopleRoutes());
    const res = await server.call("conta_azul_find_customer", {}, verified({ phone: "+55 11 98765-4321" }));
    expect(res.data.customer.customer_id).toBe(PERSON_ID);
  });

  it("finds by a CPF the customer types, with or without punctuation", async () => {
    mockFetch(peopleRoutes());
    const res = await server.call("conta_azul_find_customer", { document: "123.456.789-09" }, ANA);
    expect(res.data.customer.customer_id).toBe(PERSON_ID);
  });

  it("falls back to the free-text search when the document filter finds nobody", async () => {
    const { calls } = mockFetch([
      { path: "/v1/pessoas", reply: ({ query }) => (query.get("busca") === "12345678909" ? { items: [{ id: PERSON_ID }] } : { items: [] }) },
      { path: `/v1/pessoas/${PERSON_ID}`, reply: () => PERSON },
    ]);
    const res = await server.call("conta_azul_find_customer", { document: "12345678909" }, ANA);
    expect(res.data.customer.customer_id).toBe(PERSON_ID);
    expect(calls.map((c) => [...c.query.keys()][0])).toEqual(["documentos", "busca", undefined]);
  });

  it("refuses a caller nobody verified", async () => {
    const { calls } = mockFetch(peopleRoutes());
    const res = await server.call("conta_azul_find_customer", { document: "12345678909" }, NOBODY);
    expect(res.data.code).toBe("PRECONDITION");
    expect(calls).toEqual([]);
  });

  it("never returns another customer's record to a verified customer", async () => {
    mockFetch(peopleRoutes());
    const byDocument = await server.call("conta_azul_find_customer", { document: "987.654.321-00" }, ANA);
    expect(byDocument.data.code).toBe("NOT_FOUND");
    expect(byDocument.text).not.toContain("Eva");
    const byId = await server.call("conta_azul_find_customer", { customer_id: OTHER_ID }, ANA);
    expect(byId.data.code).toBe("NOT_FOUND");
    const byEmail = await server.call("conta_azul_find_customer", { email: "eva@example.com" }, ANA);
    expect(byEmail.data.code).toBe("PRECONDITION");
  });

  it("lets staff look anyone up", async () => {
    mockFetch(peopleRoutes());
    const res = await server.call("conta_azul_find_customer", { document: "98765432100" });
    expect(res.data.customer.name).toBe("Eva Lima");
  });

  it("asks which record when two match", async () => {
    mockFetch([
      { path: "/v1/pessoas", reply: () => ({ items: [{ id: PERSON_ID }, { id: "dup" }] }) },
      { path: `/v1/pessoas/${PERSON_ID}`, reply: () => PERSON },
      { path: "/v1/pessoas/dup", reply: () => ({ ...PERSON, id: "dup", enderecos: [{ cidade: "Campinas", estado: "SP" }] }) },
    ]);
    const res = await server.call("conta_azul_find_customer", {}, ANA);
    expect(res.data.code).toBe("PRECONDITION");
    expect(res.data.details.matches.map((m) => m.city)).toEqual(["São Paulo", "Campinas"]);
  });

  it("rejects a document that is neither a CPF nor a CNPJ before calling", async () => {
    const { calls } = mockFetch(peopleRoutes());
    const res = await server.call("conta_azul_find_customer", { document: "1234" }, ANA);
    expect(res.data.code).toBe("BAD_INPUT");
    expect(calls).toEqual([]);
  });

  it("reports an expired connection as AUTH_FAILED", async () => {
    mockFetch([
      {
        path: "/v1/pessoas",
        reply: () => ({ status: 401, body: { error: "invalid_token", error_description: "O access token fornecido é inválido ou expirou." } }),
      },
    ]);
    const res = await server.call("conta_azul_find_customer", {}, ANA);
    expect(res.data.code).toBe("AUTH_FAILED");
    expect(res.data.message).toMatch(/connect Conta Azul again/);
  });
});
