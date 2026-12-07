import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch, verified, NOBODY, mf } = require("./harness");
const { registerLeadTools, splitName } = require("../tools/leads");

let server;
beforeEach(() => {
  server = createFakeServer();
  registerLeadTools(server);
});

const nothing = { method: "crm.duplicate.findbycomm", reply: () => [] };
const addLead = { method: "crm.lead.add", reply: () => 901 };

describe("bitrix24_create_lead", () => {
  it("creates a lead with name split, multifields and the message", async () => {
    const { calls } = mockFetch([nothing, addLead]);
    const res = await server.call(
      "bitrix24_create_lead",
      { name: "Ana Maria Souza", email: " Ana@Example.com", phone: "+55 11 98765-4321", message: "Need 20 chairs", company: "Acme" },
      NOBODY,
    );
    expect(res.isError).toBe(false);
    // An unverified visitor only hears that the request was passed on.
    expect(res.data).toEqual({
      passedOn: true,
      summary: "Passed the request to the sales team in Bitrix24. Tell the customer the team will contact them.",
    });
    const sent = calls.find((c) => c.method === "crm.lead.add").body;
    expect(sent.fields).toMatchObject({
      TITLE: "Ana Maria Souza",
      NAME: "Ana Maria",
      LAST_NAME: "Souza",
      EMAIL: [{ VALUE: "ana@example.com", VALUE_TYPE: "WORK" }],
      PHONE: [{ VALUE: "+55 11 98765-4321", VALUE_TYPE: "WORK" }],
      COMMENTS: "[Unverified chat input: written in a chat whose sender was not verified as this contact. Check before acting on it.]\n\nNeed 20 chairs",
      COMPANY_TITLE: "Acme",
      OPENED: "Y",
    });
    expect(sent.fields.CONTACT_ID).toBeUndefined();
    expect(sent.params).toEqual({ REGISTER_SONET_EVENT: "Y" });
  });

  it("links the one matching contact", async () => {
    const { calls } = mockFetch([{ method: "crm.duplicate.findbycomm", reply: () => ({ CONTACT: [11] }) }, addLead]);
    await server.call("bitrix24_create_lead", { name: "Ana", email: "ana@example.com" });
    expect(calls.find((c) => c.method === "crm.lead.add").body.fields.CONTACT_ID).toBe(11);
  });

  it("adds the message to an existing open lead instead of duplicating, hiding its id from strangers", async () => {
    const { calls, methods } = mockFetch([
      { method: "crm.duplicate.findbycomm", reply: () => ({ LEAD: [70, 77] }) },
      {
        method: "crm.lead.get",
        reply: (b) => ({ ID: String(b.id), STATUS_SEMANTIC_ID: b.id === 77 ? "P" : "S", EMAIL: mf("ana@example.com") }),
      },
      { method: "crm.timeline.comment.add", reply: () => 5 },
    ]);
    const res = await server.call("bitrix24_create_lead", { name: "Ana", email: "ana@example.com", message: "Any news?" }, NOBODY);
    expect(res.data).toEqual({
      passedOn: true,
      summary: "Passed the request to the sales team in Bitrix24. Tell the customer the team will contact them.",
    });
    expect(methods()).not.toContain("crm.lead.add");
    const comment = calls.find((c) => c.method === "crm.timeline.comment.add").body;
    expect(comment.fields).toMatchObject({ ENTITY_TYPE_ID: 1, ENTITY_ID: 77 });
    expect(comment.fields.COMMENT).toMatch(/^\[Unverified chat input.*Any news\?$/s);
  });

  it("creates and shows a lead for a verified customer", async () => {
    const { calls } = mockFetch([nothing, addLead]);
    const res = await server.call(
      "bitrix24_create_lead",
      { name: "Ana", email: "ana@example.com", message: "Chairs" },
      verified({ email: "ana@example.com" }),
    );
    expect(res.data).toMatchObject({ created: true, leadId: 901 });
    expect(calls.find((c) => c.method === "crm.lead.add").body.fields.COMMENTS).toBe("Chairs");
  });

  it("shows the existing lead id to the verified owner", async () => {
    mockFetch([
      { method: "crm.duplicate.findbycomm", reply: () => ({ LEAD: [77] }) },
      { method: "crm.lead.get", reply: () => ({ ID: "77", STATUS_SEMANTIC_ID: "P", EMAIL: mf("ana@example.com") }) },
    ]);
    const res = await server.call("bitrix24_create_lead", { name: "Ana", email: "ana@example.com" }, verified({ email: "ana@example.com" }));
    expect(res.data).toMatchObject({ created: false, leadId: 77 });
  });

  it("needs a name and an email or phone before calling Bitrix24", async () => {
    const { calls } = mockFetch([]);
    expect((await server.call("bitrix24_create_lead", { name: "Ana" })).data.code).toBe("BAD_INPUT");
    expect((await server.call("bitrix24_create_lead", { name: " ", email: "a@b.co" })).data.code).toBe("BAD_INPUT");
    expect(calls).toHaveLength(0);
  });

  it("reports OUTCOME_UNKNOWN when the add fails server-side, without retrying", async () => {
    const { methods } = mockFetch([nothing, { method: "crm.lead.add", reply: () => ({ status: 502, body: { error: "BAD_GATEWAY" } }) }]);
    const res = await server.call("bitrix24_create_lead", { name: "Ana", email: "ana@example.com" });
    expect(res.data.code).toBe("OUTCOME_UNKNOWN");
    expect(methods().filter((m) => m === "crm.lead.add")).toHaveLength(1);
  });

  it("maps an access-denied employee to SCOPE_MISSING", async () => {
    mockFetch([nothing, { method: "crm.lead.add", reply: () => ({ status: 400, body: { error: "", error_description: "Access denied." } }) }]);
    const res = await server.call("bitrix24_create_lead", { name: "Ana", email: "ana@example.com" });
    expect(res.data.code).toBe("SCOPE_MISSING");
  });
});

describe("splitName", () => {
  it("keeps single names as first name", () => {
    expect(splitName("Ana")).toEqual({ NAME: "Ana" });
  });
});
