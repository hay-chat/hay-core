/**
 * The RD Station Marketing write tools against a stubbed API: what they send,
 * what they refuse, and that nothing is written when a check fails.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch, verified, NOBODY } = require("./harness");
const { registerMarketingTools } = require("../tools/marketing");
const marketing = require("../lib/marketing");
const { mktContact, FIELDS } = require("./fixtures");

const EVENTS = "/platform/events";
const BY_EMAIL = "/platform/contacts/email:ana%40example.com";
const FIELDS_ROUTE = { path: "/platform/contacts/fields", reply: () => FIELDS };
const ANA = verified({ email: "ana@example.com", phone: "+55 11 98765-4321" });

let server;
beforeEach(() => {
  process.env.RD_MARKETING_ACCESS_TOKEN = "mkt-token";
  delete process.env.RD_CONVERSION_IDENTIFIER;
  marketing.resetCache();
  server = createFakeServer();
  registerMarketingTools(server);
});

const error = (res) => JSON.parse(res.text);
const writes = (calls) => calls.filter((c) => c.method !== "GET");

describe("rdstation_record_conversion", () => {
  it("captures a lead with the configured conversion name, tags, custom fields and consent", async () => {
    process.env.RD_CONVERSION_IDENTIFIER = "lead-chat";
    const { calls } = mockFetch([
      FIELDS_ROUTE,
      { method: "POST", path: EVENTS, reply: () => ({ event_uuid: "ev-1" }) },
    ]);
    const res = await server.call(
      "rdstation_record_conversion",
      {
        email: "Ana@Example.com",
        phone: "(11) 98765-4321",
        name: " Ana Souza ",
        company: "Loja da Ana",
        tags: "chat, interesse-pro, Chat",
        custom_fields: { "plano de interesse": "Pro", origem: "whatsapp" },
        consent_to_marketing: true,
      },
      ANA,
    );

    expect(res.isError).toBe(false);
    const post = calls.find((c) => c.method === "POST");
    expect(post.query.get("event_type")).toBe("conversion");
    expect(post.init.headers).toMatchObject({
      Authorization: "Bearer mkt-token",
      "Content-Type": "application/json",
    });
    expect(post.body).toEqual({
      event_type: "CONVERSION",
      event_family: "CDP",
      payload: {
        conversion_identifier: "lead-chat",
        email: "ana@example.com",
        phone: "+5511987654321",
        name: "Ana Souza",
        company_name: "Loja da Ana",
        tags: ["chat", "interesse-pro"],
        cf_plano: "Pro",
        cf_origem: "whatsapp",
        legal_bases: [{ category: "communications", type: "consent", status: "granted" }],
      },
    });
    expect(res.data).toMatchObject({ recorded: true, conversion: "lead-chat", eventUuid: "ev-1" });
    expect(res.data.summary).toMatch(/^Recorded the "lead-chat" conversion for ana@example.com/);
  });

  it("accepts a phone alone, a custom conversion name, and sends no consent unless given", async () => {
    const { calls } = mockFetch([{ method: "POST", path: EVENTS, reply: () => ({ event_uuid: "ev-2" }) }]);
    const res = await server.call("rdstation_record_conversion", {
      phone: "11987654321",
      conversion: "falou-com-suporte",
    });
    expect(res.isError).toBe(false);
    expect(calls).toHaveLength(1);
    expect(calls[0].body.payload).toEqual({
      conversion_identifier: "falou-com-suporte",
      phone: "+5511987654321",
    });
  });

  it("records only the merchant's conversion for an unverified visitor: no tags, fields, consent or own name", async () => {
    process.env.RD_CONVERSION_IDENTIFIER = "lead-chat";
    const { calls } = mockFetch([
      { path: BY_EMAIL, reply: () => ({ status: 404, body: {} }) },
      { method: "POST", path: EVENTS, reply: () => ({ event_uuid: "ev-3" }) },
    ]);
    const res = await server.call(
      "rdstation_record_conversion",
      {
        email: "ana@example.com",
        name: "Ana Souza",
        conversion: "cliente-vip",
        tags: "vip",
        custom_fields: { "plano de interesse": "Enterprise" },
        consent_to_marketing: true,
      },
      NOBODY,
    );
    expect(res.isError).toBe(false);
    // No contact yet: the name is kept for the new lead; nothing else is.
    expect(writes(calls)[0].body.payload).toEqual({
      conversion_identifier: "lead-chat",
      email: "ana@example.com",
      name: "Ana Souza",
    });
    expect(calls.some((c) => c.path === "/platform/contacts/fields")).toBe(false);
    expect(res.data.ignored).toEqual(["conversion", "custom_fields", "tags", "consent_to_marketing"]);
  });

  it("never overwrites an existing contact's profile for an unverified visitor, with the same answer", async () => {
    const event = { method: "POST", path: EVENTS, reply: () => ({ event_uuid: "ev-4" }) };
    const { calls } = mockFetch([{ path: BY_EMAIL, reply: () => mktContact() }, event]);
    const args = { email: "ana@example.com", name: "Mallory", company: "Evil Co", city: "X" };
    const existing = await server.call("rdstation_record_conversion", args, NOBODY);
    expect(writes(calls)[0].body.payload).toEqual({
      conversion_identifier: "hay-chat",
      email: "ana@example.com",
    });
    mockFetch([{ path: BY_EMAIL, reply: () => ({ status: 404, body: {} }) }, event]);
    const fresh = await server.call("rdstation_record_conversion", args, NOBODY);
    expect(existing.text).toBe(fresh.text);
  });

  it("does not record consent from staff or from a verified customer for another email", async () => {
    const { calls } = mockFetch([
      { path: /\/platform\/contacts\//, reply: () => ({ status: 404, body: {} }) },
      { method: "POST", path: EVENTS, reply: () => ({ event_uuid: "ev-5" }) },
    ]);
    await server.call("rdstation_record_conversion", { email: "bo@example.com", consent_to_marketing: true });
    await server.call(
      "rdstation_record_conversion",
      { email: "bo@example.com", consent_to_marketing: true, tags: "x" },
      ANA,
    );
    for (const post of writes(calls)) expect(post.body.payload.legal_bases).toBeUndefined();
    expect(writes(calls)[1].body.payload.tags).toBeUndefined();
  });

  it("refuses an unknown custom field before sending anything", async () => {
    const { calls } = mockFetch([FIELDS_ROUTE, { method: "POST", path: EVENTS, reply: () => ({}) }]);
    const res = await server.call("rdstation_record_conversion", {
      email: "ana@example.com",
      custom_fields: { "Cor favorita": "azul" },
    });
    const err = error(res);
    expect(err.code).toBe("BAD_INPUT");
    expect(err.message).toMatch(/Plano de interesse, Origem/);
    expect(writes(calls)).toEqual([]);
  });

  it("needs an email or phone", async () => {
    const { calls } = mockFetch([]);
    const res = await server.call("rdstation_record_conversion", { name: "Ana" });
    expect(error(res).code).toBe("BAD_INPUT");
    expect(calls).toEqual([]);
  });

  it("relays RD Station's validation message", async () => {
    mockFetch([
      {
        method: "POST",
        path: EVENTS,
        reply: () => ({
          status: 400,
          body: { errors: [{ error_type: "INVALID", error_message: "It is not valid", path: "$.payload.phone" }] },
        }),
      },
    ]);
    const res = await server.call("rdstation_record_conversion", { email: "ana@example.com" });
    expect(error(res)).toMatchObject({
      code: "BAD_INPUT",
      message: "RD Station Marketing refused: payload.phone: It is not valid",
    });
  });

  it("retries a rate-limited conversion, then reports RATE_LIMITED", async () => {
    const { calls } = mockFetch([{ method: "POST", path: EVENTS, reply: () => ({ status: 429, body: {} }) }]);
    const res = await server.call("rdstation_record_conversion", { email: "ana@example.com" });
    expect(error(res)).toMatchObject({ code: "RATE_LIMITED", retryable: true });
    expect(calls).toHaveLength(3);
  }, 10000);

  it("does not retry a conversion that failed on RD Station's side", async () => {
    const { calls } = mockFetch([{ method: "POST", path: EVENTS, reply: () => ({ status: 502, body: {} }) }]);
    const res = await server.call("rdstation_record_conversion", { email: "ana@example.com" });
    expect(error(res).code).toBe("OUTCOME_UNKNOWN");
    expect(calls).toHaveLength(1);
  });
});

describe("rdstation_save_contact", () => {
  it("patches the verified customer's contact without the email in the body", async () => {
    const { calls } = mockFetch([
      FIELDS_ROUTE,
      { method: "PATCH", path: BY_EMAIL, reply: ({ body }) => mktContact(body) },
    ]);
    const res = await server.call(
      "rdstation_save_contact",
      { email: "ana@example.com", city: "Curitiba", state: "PR", custom_fields: { Plano: "Pro" } },
      ANA,
    );
    expect(res.isError).toBe(false);
    const patch = calls.find((c) => c.method === "PATCH");
    expect(patch.body).toEqual({ city: "Curitiba", state: "PR", cf_plano: "Pro" });
    expect(res.data.changed).toEqual(["city", "state", "cf_plano"]);
  });

  it("saves a phone the customer typed as the mobile phone", async () => {
    const { calls } = mockFetch([{ method: "PATCH", path: BY_EMAIL, reply: () => mktContact() }]);
    await server.call("rdstation_save_contact", { email: "ana@example.com", phone: "11 98765-4321", name: "Ana S." }, ANA);
    expect(calls[0].body).toEqual({ name: "Ana S.", mobile_phone: "+5511987654321" });
  });

  it("identifies by phone when that is all the customer gave", async () => {
    const { calls } = mockFetch([
      { method: "PATCH", path: "/platform/contacts/phone:%2B5511987654321", reply: () => mktContact() },
    ]);
    const res = await server.call("rdstation_save_contact", { phone: "+55 11 98765-4321", name: "Ana" });
    expect(res.isError).toBe(false);
    expect(calls[0].body).toEqual({ name: "Ana" });
  });

  it("refuses an unverified visitor and points to the conversion tool", async () => {
    const { calls } = mockFetch([]);
    const res = await server.call("rdstation_save_contact", { email: "ana@example.com", name: "X" }, NOBODY);
    const err = error(res);
    expect(err.code).toBe("PRECONDITION");
    expect(err.message).toMatch(/rdstation_record_conversion/);
    expect(calls).toEqual([]);
  });

  it("refuses to change someone else's contact", async () => {
    const { calls } = mockFetch([]);
    const res = await server.call("rdstation_save_contact", { email: "bob@example.com", name: "X" }, ANA);
    expect(error(res).code).toBe("PRECONDITION");
    expect(calls).toEqual([]);
  });

  it("needs at least one field", async () => {
    const { calls } = mockFetch([]);
    const res = await server.call("rdstation_save_contact", { email: "ana@example.com" });
    expect(error(res).code).toBe("BAD_INPUT");
    expect(calls).toEqual([]);
  });

  it("explains the daily per-contact update limit", async () => {
    mockFetch([{ method: "PATCH", path: BY_EMAIL, reply: () => ({ status: 429, body: {} }) }]);
    const res = await server.call("rdstation_save_contact", { email: "ana@example.com", city: "X" });
    expect(error(res).code).toBe("RATE_LIMITED");
    expect(error(res).message).toMatch(/24 updates/);
  }, 10000);
});

describe("rdstation_tag_contact", () => {
  it("adds tags with the tag endpoint, leaving the others alone", async () => {
    const { calls } = mockFetch([
      {
        method: "POST",
        path: `${BY_EMAIL}/tag`,
        reply: ({ body }) => mktContact({ tags: ["cliente", "newsletter", ...body.tags] }),
      },
    ]);
    const res = await server.call("rdstation_tag_contact", { email: "ana@example.com", add: ["vip"] }, ANA);
    expect(calls.map((c) => c.method)).toEqual(["POST"]);
    expect(calls[0].body).toEqual({ tags: ["vip"] });
    expect(res.data.tags).toEqual(["cliente", "newsletter", "vip"]);
    expect(res.data.summary).toBe("Added vip. Tags now: cliente, newsletter, vip.");
  });

  it("removes tags by reading the list and patching it without them", async () => {
    const { calls } = mockFetch([
      { path: BY_EMAIL, reply: () => mktContact({ tags: ["cliente", "Newsletter", "carrinho"] }) },
      { method: "PATCH", path: BY_EMAIL, reply: ({ body }) => mktContact({ tags: body.tags }) },
    ]);
    const res = await server.call(
      "rdstation_tag_contact",
      { email: "ana@example.com", remove: "newsletter", add: "vip, cliente" },
      ANA,
    );
    expect(calls.map((c) => c.method)).toEqual(["GET", "PATCH"]);
    expect(calls[1].body).toEqual({ tags: ["cliente", "carrinho", "vip"] });
    expect(res.data.tags).toEqual(["cliente", "carrinho", "vip"]);
  });

  it("answers NOT_FOUND when there is no contact to tag", async () => {
    mockFetch([
      {
        method: "POST",
        path: `${BY_EMAIL}/tag`,
        reply: () => ({ status: 404, body: { errors: { error_type: "RESOURCE_NOT_FOUND", error_message: "Lead not found." } } }),
      },
    ]);
    const res = await server.call("rdstation_tag_contact", { email: "ana@example.com", add: "vip" });
    expect(error(res).code).toBe("NOT_FOUND");
    expect(error(res).message).toMatch(/rdstation_record_conversion/);
  });

  it("does not patch when the contact to untag does not exist", async () => {
    const { calls } = mockFetch([{ path: BY_EMAIL, reply: () => ({ status: 404, body: {} }) }]);
    const res = await server.call("rdstation_tag_contact", { email: "ana@example.com", remove: "vip" });
    expect(error(res).code).toBe("NOT_FOUND");
    expect(writes(calls)).toEqual([]);
  });

  it("refuses an unverified visitor", async () => {
    const { calls } = mockFetch([]);
    const res = await server.call("rdstation_tag_contact", { email: "ana@example.com", add: "vip" }, NOBODY);
    expect(error(res).code).toBe("PRECONDITION");
    expect(calls).toEqual([]);
  });

  it("needs a tag", async () => {
    mockFetch([]);
    const res = await server.call("rdstation_tag_contact", { email: "ana@example.com", add: " , " });
    expect(error(res).code).toBe("BAD_INPUT");
  });
});
