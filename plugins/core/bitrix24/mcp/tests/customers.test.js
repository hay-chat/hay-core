import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch, verified, NOBODY, ANA, STAGES, DEAL, mf, SECRET } = require("./harness");
const { registerCustomerTools } = require("../tools/customers");

/** findbycomm finds Ana by her email or phone. */
const findAna = {
  method: "crm.duplicate.findbycomm",
  reply: (body) =>
    body.values.some((v) => v === "ana@example.com" || v.replace(/\D/g, "").endsWith("987654321"))
      ? { CONTACT: [11] }
      : [],
};
const getAna = { method: "crm.contact.get", reply: () => ANA };
const anaDeals = { method: "crm.item.list", reply: () => ({ result: { items: [DEAL] }, total: 1 }) };
const stages = { method: "crm.status.list", reply: () => STAGES };

let server;
beforeEach(() => {
  server = createFakeServer();
  registerCustomerTools(server);
});

describe("bitrix24_find_customer", () => {
  it("returns the contact with open deals and stage names", async () => {
    const { calls } = mockFetch([findAna, getAna, anaDeals, stages]);
    const res = await server.call("bitrix24_find_customer", { email: " Ana@Example.com " });
    expect(res.isError).toBe(false);
    expect(res.data.found).toBe(true);
    expect(res.data.contacts[0]).toMatchObject({
      id: 11,
      name: "Ana Souza",
      emails: ["ana@example.com"],
      openDeals: { deals: [{ id: 501, title: "Office chairs", stage: "New", state: "open" }], more: 0 },
    });
    expect(res.data.summary).toMatch(/contact \(#11\) with 1 open deal/);
    const find = calls.find((c) => c.method === "crm.duplicate.findbycomm");
    expect(find.body).toEqual({ type: "EMAIL", values: ["ana@example.com"] });
    const list = calls.find((c) => c.method === "crm.item.list");
    expect(list.body.filter).toEqual({ contactId: 11, stageSemanticId: "P" });
  });

  it("answers the verified customer with their own record", async () => {
    mockFetch([findAna, getAna, anaDeals, stages]);
    const res = await server.call("bitrix24_find_customer", {}, verified({ email: "ana@example.com" }));
    expect(res.data.found).toBe(true);
  });

  it("refuses when nobody is verified, without calling Bitrix24", async () => {
    const { calls } = mockFetch([]);
    const res = await server.call("bitrix24_find_customer", { email: "ana@example.com" }, NOBODY);
    expect(res.isError).toBe(true);
    expect(res.data.code).toBe("PRECONDITION");
    expect(calls).toHaveLength(0);
  });

  it("refuses another person's email for a verified customer", async () => {
    const { calls } = mockFetch([]);
    const res = await server.call(
      "bitrix24_find_customer",
      { email: "ana@example.com" },
      verified({ email: "bruno@example.com" }),
    );
    expect(res.data.code).toBe("PRECONDITION");
    expect(calls).toHaveLength(0);
  });

  it("returns found=false when nothing matches", async () => {
    mockFetch([findAna]);
    const res = await server.call("bitrix24_find_customer", { email: "nobody@example.com" });
    expect(res.data).toMatchObject({ found: false });
    expect(res.data.summary).toMatch(/bitrix24_create_lead/);
  });

  it("includes leads (open/converted) next to contacts", async () => {
    mockFetch([
      { method: "crm.duplicate.findbycomm", reply: () => ({ LEAD: [77] }) },
      {
        method: "crm.lead.get",
        reply: () => ({ ID: "77", TITLE: "Chairs", NAME: "Ana", STATUS_ID: "NEW", STATUS_SEMANTIC_ID: "P", EMAIL: mf("ana@example.com") }),
      },
    ]);
    const res = await server.call("bitrix24_find_customer", { email: "ana@example.com" });
    expect(res.data.contacts).toEqual([]);
    expect(res.data.leads[0]).toMatchObject({ id: 77, state: "open" });
  });

  it("maps a rejected webhook to AUTH_FAILED with no secret in the text", async () => {
    mockFetch([
      { method: "crm.duplicate.findbycomm", reply: () => ({ status: 401, body: { error: "INVALID_CREDENTIALS", error_description: "Invalid request credentials" } }) },
    ]);
    const res = await server.call("bitrix24_find_customer", { email: "ana@example.com" });
    expect(res.data.code).toBe("AUTH_FAILED");
    expect(res.text).not.toContain(SECRET);
  });

  it("maps throttling to RATE_LIMITED", async () => {
    mockFetch([
      { method: "crm.duplicate.findbycomm", reply: () => ({ status: 429, body: { error: "OPERATION_TIME_LIMIT" } }) },
    ]);
    const res = await server.call("bitrix24_find_customer", { phone: "+55 11 98765-4321" });
    expect(res.data.code).toBe("RATE_LIMITED");
  });
});

describe("bitrix24_update_contact", () => {
  it("adds an email and removes a phone by its multifield id", async () => {
    const update = { method: "crm.contact.update", reply: () => true };
    const { calls } = mockFetch([findAna, getAna, update]);
    const res = await server.call("bitrix24_update_contact", {
      email: "ana@example.com",
      add_email: "Ana.Souza@NewCo.com",
      remove_phone: "11 98765 4321",
      position: "Head of purchasing",
    });
    expect(res.isError).toBe(false);
    expect(res.data.updated).toBe(true);
    const sent = calls.find((c) => c.method === "crm.contact.update").body;
    expect(sent).toEqual({
      id: 11,
      fields: {
        POST: "Head of purchasing",
        EMAIL: [{ VALUE: "ana.souza@newco.com", VALUE_TYPE: "WORK" }],
        PHONE: [{ ID: "100", DELETE: "Y" }],
      },
      params: { REGISTER_HISTORY_EVENT: "Y" },
    });
  });

  it("does not write when the verified customer is someone else", async () => {
    const { methods } = mockFetch([findAna, getAna]);
    const res = await server.call(
      "bitrix24_update_contact",
      { email: "ana@example.com", first_name: "Hacked" },
      verified({ email: "bruno@example.com" }),
    );
    expect(res.data.code).toBe("PRECONDITION");
    expect(methods()).not.toContain("crm.contact.update");
  });

  it("lets the verified customer update their own contact", async () => {
    const { methods } = mockFetch([findAna, getAna, { method: "crm.contact.update", reply: () => true }]);
    const res = await server.call(
      "bitrix24_update_contact",
      { last_name: "Souza Lima" },
      verified({ email: "ana@example.com" }),
    );
    expect(res.data.updated).toBe(true);
    expect(methods()).toContain("crm.contact.update");
  });

  it("returns NOT_FOUND pointing at create_lead", async () => {
    mockFetch([findAna]);
    const res = await server.call("bitrix24_update_contact", { email: "new@example.com", first_name: "X" });
    expect(res.data.code).toBe("NOT_FOUND");
    expect(res.data.message).toMatch(/bitrix24_create_lead/);
  });

  it("asks which one when several contacts match", async () => {
    const { methods } = mockFetch([{ method: "crm.duplicate.findbycomm", reply: () => ({ CONTACT: [11, 12] }) }]);
    const res = await server.call("bitrix24_update_contact", { email: "ana@example.com", first_name: "Ana" });
    expect(res.data.code).toBe("BAD_INPUT");
    expect(res.data.details.contactIds).toEqual([11, 12]);
    expect(methods()).not.toContain("crm.contact.update");
  });

  it("refuses an empty change and a bad email before any call", async () => {
    const { calls } = mockFetch([]);
    expect((await server.call("bitrix24_update_contact", { email: "ana@example.com" })).data.code).toBe("BAD_INPUT");
    expect((await server.call("bitrix24_update_contact", { email: "ana@example.com", add_email: "nope" })).data.code).toBe("BAD_INPUT");
    expect(calls).toHaveLength(0);
  });

  it("refuses removing an email that is not on the contact", async () => {
    const { methods } = mockFetch([findAna, getAna]);
    const res = await server.call("bitrix24_update_contact", { email: "ana@example.com", remove_email: "other@example.com" });
    expect(res.data.code).toBe("BAD_INPUT");
    expect(methods()).not.toContain("crm.contact.update");
  });

  it("reports OUTCOME_UNKNOWN when the update fails server-side", async () => {
    mockFetch([findAna, getAna, { method: "crm.contact.update", reply: () => ({ status: 500, body: { error: "INTERNAL_SERVER_ERROR" } }) }]);
    const res = await server.call("bitrix24_update_contact", { email: "ana@example.com", first_name: "Ana" });
    expect(res.data.code).toBe("OUTCOME_UNKNOWN");
  });
});
