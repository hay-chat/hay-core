/**
 * rdstation_find_contact against stubbed RD Station Marketing and CRM APIs.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch, verified, NOBODY } = require("./harness");
const { registerContactTools } = require("../tools/contacts");
const marketing = require("../lib/marketing");
const crm = require("../lib/crm");
const { UUID, mktContact, FIELDS, FUNNEL, EVENTS, crmContact, crmDeal } = require("./fixtures");

const BY_EMAIL = "/platform/contacts/email:ana%40example.com";
const BY_PHONE = "/platform/contacts/phone:%2B5511987654321";

const MKT_ROUTES = [
  { path: BY_EMAIL, reply: () => mktContact() },
  { path: `/platform/contacts/uuid:${UUID}/funnels/default`, reply: () => FUNNEL },
  { path: `/platform/contacts/${UUID}/events`, reply: () => EVENTS },
  { path: "/platform/contacts/fields", reply: () => FIELDS },
];
const CRM_ROUTES = [
  { path: "/api/v1/contacts", reply: () => ({ contacts: [crmContact()], total: 1, has_more: false }) },
  { path: "/api/v1/deals/d1", reply: () => crmDeal() },
  {
    path: "/api/v1/deals/d0",
    reply: () => crmDeal({ id: "d0", _id: "d0", name: "Plano Basic", win: true, deal_stage: { name: "Fechado" } }),
  },
];

function serverFor(products) {
  const server = createFakeServer();
  registerContactTools(server, products);
  return server;
}

const error = (res) => JSON.parse(res.text);

beforeEach(() => {
  process.env.RD_MARKETING_ACCESS_TOKEN = "mkt-token";
  process.env.RD_CRM_API_TOKEN = "crm-token";
  marketing.resetCache();
  crm.resetCache();
});

describe("rdstation_find_contact", () => {
  it("returns the Marketing profile and the CRM deals in one call", async () => {
    const { calls } = mockFetch([...MKT_ROUTES, ...CRM_ROUTES]);
    const res = await serverFor({ marketing: true, crm: true }).call("rdstation_find_contact", {
      email: " Ana@Example.com ",
    });

    expect(res.isError).toBe(false);
    const m = res.data.marketing.contact;
    expect(m).toMatchObject({
      uuid: UUID,
      name: "Ana Souza",
      tags: ["cliente", "newsletter"],
      lifecycleStage: "Qualified Lead",
      opportunity: true,
      owner: "vendas@loja.com.br",
      customFields: { "Plano de interesse": "Pro" },
      recentConversions: [{ conversion: "landing-page-pro", at: "2026-11-30T12:00:00.000Z" }],
    });
    expect(m.bio).toBeUndefined();
    expect(m.links).toBeUndefined();

    const c = res.data.crm;
    expect(c.contact).toMatchObject({ id: "c1", emails: ["ana@example.com"] });
    expect(c.deals.map((d) => [d.name, d.status, d.stage])).toEqual([
      ["Plano Pro", "open", "Proposta enviada"],
      ["Plano Basic", "won", "Fechado"],
    ]);
    expect(res.data.summary).toBe(
      "RD Station Marketing: Ana Souza, stage Qualified Lead (opportunity), tags: cliente, newsletter. " +
        "RD Station CRM: Ana Souza, 1 open deal (latest: Plano Pro, stage Proposta enviada).",
    );

    const mktCall = calls.find((c) => c.path === BY_EMAIL);
    expect(mktCall.init.headers.Authorization).toBe("Bearer mkt-token");
    const crmCall = calls.find((c) => c.path === "/api/v1/contacts");
    expect(crmCall.query.get("email")).toBe("ana@example.com");
    expect(crmCall.query.get("token")).toBe("crm-token");
    expect(calls.find((c) => c.path === `/platform/contacts/${UUID}/events`).query.get("order")).toBe(
      "created_at:desc",
    );
  });

  it("falls back to the phone when the email is not in Marketing", async () => {
    const { calls } = mockFetch([
      { path: BY_EMAIL, reply: () => ({ status: 404, body: { errors: { error_type: "RESOURCE_NOT_FOUND" } } }) },
      { path: BY_PHONE, reply: () => mktContact({ email: "other@example.com" }) },
      ...MKT_ROUTES.slice(1),
    ]);
    const res = await serverFor({ marketing: true, crm: false }).call("rdstation_find_contact", {
      email: "ana@example.com",
      phone: "(11) 98765-4321",
    });
    expect(res.data.marketing.found).toBe(true);
    expect(calls.map((c) => c.path).slice(0, 2)).toEqual([BY_EMAIL, BY_PHONE]);
    expect(res.data.crm).toBeUndefined();
  });

  it("keeps the funnel optional: a refused funnel read still returns the profile", async () => {
    mockFetch([
      MKT_ROUTES[0],
      { path: `/platform/contacts/uuid:${UUID}/funnels/default`, reply: () => ({ status: 429, body: {} }) },
      ...MKT_ROUTES.slice(2),
    ]);
    const res = await serverFor({ marketing: true, crm: false }).call("rdstation_find_contact", {
      email: "ana@example.com",
    });
    expect(res.isError).toBe(false);
    expect(res.data.marketing.contact.lifecycleStage).toBeUndefined();
  }, 10000);

  it("a verified customer is looked up by their own details, never someone else's", async () => {
    const { calls } = mockFetch([...MKT_ROUTES, ...CRM_ROUTES]);
    const server = serverFor({ marketing: true, crm: true });

    const own = await server.call("rdstation_find_contact", {}, verified({ email: "ana@example.com" }));
    expect(own.isError).toBe(false);
    expect(own.data.marketing.contact.email).toBe("ana@example.com");

    const before = calls.length;
    const other = await server.call(
      "rdstation_find_contact",
      { email: "someone@else.com" },
      verified({ email: "ana@example.com" }),
    );
    expect(error(other)).toMatchObject({ code: "PRECONDITION" });
    expect(calls.length).toBe(before);
  });

  it("refuses an unverified caller before any request", async () => {
    const { calls } = mockFetch([...MKT_ROUTES]);
    const res = await serverFor({ marketing: true, crm: true }).call(
      "rdstation_find_contact",
      { email: "ana@example.com" },
      NOBODY,
    );
    expect(error(res).code).toBe("PRECONDITION");
    expect(calls).toEqual([]);
  });

  it("answers NOT_FOUND with the capture tools as next step", async () => {
    mockFetch([
      { path: BY_EMAIL, reply: () => ({ status: 404, body: { errors: { error_type: "RESOURCE_NOT_FOUND" } } }) },
      { path: "/api/v1/contacts", reply: () => ({ contacts: [], total: 0 }) },
    ]);
    const res = await serverFor({ marketing: true, crm: true }).call("rdstation_find_contact", {
      email: "new@example.com",
    });
    const err = error(res);
    expect(err.code).toBe("NOT_FOUND");
    expect(err.message).toMatch(/rdstation_record_conversion/);
    expect(err.message).toMatch(/rdstation_crm_create_deal/);
  });

  it("ignores CRM contacts whose email only partially matches", async () => {
    mockFetch([
      {
        path: "/api/v1/contacts",
        reply: () => ({ contacts: [crmContact({ emails: [{ email: "ana@example.com.br" }] })] }),
      },
    ]);
    const res = await serverFor({ marketing: false, crm: true }).call("rdstation_find_contact", {
      email: "ana@example.com",
    });
    expect(error(res).code).toBe("NOT_FOUND");
  });

  it("still answers from one product when the other is down", async () => {
    mockFetch([...MKT_ROUTES, { path: "/api/v1/contacts", reply: () => ({ status: 401, body: { error: "x" } }) }]);
    const res = await serverFor({ marketing: true, crm: true }).call("rdstation_find_contact", {
      email: "ana@example.com",
    });
    expect(res.isError).toBe(false);
    expect(res.data.marketing.found).toBe(true);
    expect(res.data.crm).toMatchObject({ found: false });
    expect(res.data.crm.error).toMatch(/rejected the token/);
    expect(res.data.summary).toMatch(/RD Station CRM could not be read/);
  });

  it("maps an expired Marketing connection to AUTH_FAILED", async () => {
    mockFetch([
      { path: BY_EMAIL, reply: () => ({ status: 401, body: { errors: [{ error_type: "UNAUTHORIZED" }] } }) },
    ]);
    const res = await serverFor({ marketing: true, crm: false }).call("rdstation_find_contact", {
      email: "ana@example.com",
    });
    expect(error(res)).toMatchObject({ code: "AUTH_FAILED", retryable: false });
    expect(error(res).message).toMatch(/reconnect RD Station Marketing/);
  });

  it("asks for an email or phone when given neither, or a malformed one", async () => {
    mockFetch([]);
    const server = serverFor({ marketing: true, crm: true });
    expect(error(await server.call("rdstation_find_contact", {})).code).toBe("BAD_INPUT");
    expect(error(await server.call("rdstation_find_contact", { email: "ana@" })).code).toBe("BAD_INPUT");
    expect(error(await server.call("rdstation_find_contact", { phone: "1234" })).code).toBe("BAD_INPUT");
  });
});
