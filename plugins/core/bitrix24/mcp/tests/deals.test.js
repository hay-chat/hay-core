import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch, verified, NOBODY, ANA, STAGES, DEAL } = require("./harness");
const { registerDealTools } = require("../tools/deals");

const findAna = {
  method: "crm.duplicate.findbycomm",
  reply: (b) => (b.values.includes("ana@example.com") ? { CONTACT: [11] } : []),
};
const getAna = { method: "crm.contact.get", reply: () => ANA };
const pipelines = {
  method: "crm.category.list",
  reply: () => ({
    categories: [
      { id: 0, name: "General", isDefault: "Y" },
      { id: 3, name: "Renewals", isDefault: "N" },
    ],
  }),
};
const stages = { method: "crm.status.list", reply: () => STAGES };
const deals = (items) => ({ method: "crm.item.list", reply: () => ({ result: { items }, total: items.length }) });

let server;
beforeEach(() => {
  server = createFakeServer();
  registerDealTools(server);
});

describe("bitrix24_find_or_create_deal", () => {
  it("reuses the open deal in the pipeline", async () => {
    const { methods } = mockFetch([findAna, getAna, pipelines, deals([DEAL]), stages]);
    const res = await server.call("bitrix24_find_or_create_deal", { email: "ana@example.com" });
    expect(res.data).toMatchObject({ created: false, deal: { id: 501, stage: "New" } });
    expect(methods()).not.toContain("crm.item.add");
  });

  it("creates a deal in the named pipeline linked to the contact", async () => {
    const { calls } = mockFetch([
      findAna,
      getAna,
      pipelines,
      deals([DEAL]),
      { method: "crm.item.add", reply: (b) => ({ item: { id: 777, ...b.fields, stageId: "C3:NEW", stageSemanticId: "P" } }) },
      stages,
    ]);
    const res = await server.call("bitrix24_find_or_create_deal", {
      email: "ana@example.com",
      pipeline: "renewals",
      title: "Annual plan",
      amount: 1200,
      currency: "brl",
    });
    expect(res.data).toMatchObject({ created: true, deal: { id: 777, title: "Annual plan" } });
    const sent = calls.find((c) => c.method === "crm.item.add").body;
    expect(sent).toEqual({
      entityTypeId: 2,
      fields: { title: "Annual plan", categoryId: 3, contactIds: [11], opportunity: 1200, currencyId: "BRL" },
    });
    expect(calls.find((c) => c.method === "crm.status.list").body.filter).toEqual({ ENTITY_ID: "DEAL_STAGE_3" });
  });

  it("ignores the amount a customer names", async () => {
    const { calls } = mockFetch([
      findAna,
      getAna,
      pipelines,
      deals([]),
      { method: "crm.item.add", reply: (b) => ({ item: { id: 777, ...b.fields, stageId: "NEW", stageSemanticId: "P" } }) },
      stages,
    ]);
    const res = await server.call(
      "bitrix24_find_or_create_deal",
      { email: "ana@example.com", title: "Chairs", amount: 1, currency: "brl" },
      verified({ email: "ana@example.com" }),
    );
    expect(res.data.created).toBe(true);
    expect(calls.find((c) => c.method === "crm.item.add").body.fields).toEqual({
      title: "Chairs",
      categoryId: 0,
      contactIds: [11],
    });
  });

  it("refuses an unverified caller before any call", async () => {
    const { calls } = mockFetch([]);
    const res = await server.call("bitrix24_find_or_create_deal", { email: "ana@example.com" }, NOBODY);
    expect(res.data.code).toBe("PRECONDITION");
    expect(calls).toHaveLength(0);
  });

  it("returns the pipeline options for an unknown pipeline", async () => {
    const { methods } = mockFetch([findAna, getAna, pipelines]);
    const res = await server.call("bitrix24_find_or_create_deal", { email: "ana@example.com", pipeline: "Wholesale" });
    expect(res.data.code).toBe("BAD_INPUT");
    expect(res.data.message).toMatch(/General, Renewals/);
    expect(methods()).not.toContain("crm.item.add");
  });
});

describe("bitrix24_move_deal_stage", () => {
  const update = { method: "crm.item.update", reply: (b) => ({ item: { ...DEAL, ...b.fields } }) };

  it("is staff only: a verified customer cannot move even their own deal", async () => {
    const { calls } = mockFetch([findAna, getAna, deals([DEAL]), stages, update]);
    for (const who of [verified({ email: "ana@example.com" }), NOBODY]) {
      const res = await server.call("bitrix24_move_deal_stage", { email: "ana@example.com", stage: "negotiation" }, who);
      expect(res.data.code).toBe("PRECONDITION");
      expect(res.data.message).toMatch(/bitrix24_add_comment/);
    }
    expect(calls).toHaveLength(0);
  });

  it("moves the contact's only open deal by stage name, for staff", async () => {
    const { calls } = mockFetch([findAna, getAna, deals([DEAL]), stages, update]);
    const res = await server.call("bitrix24_move_deal_stage", { email: "ana@example.com", stage: "negotiation" });
    expect(res.data).toMatchObject({ moved: true, deal: { stage: "Negotiation" } });
    expect(res.data.summary).toMatch(/from New to Negotiation/);
    expect(calls.find((c) => c.method === "crm.item.update").body).toEqual({
      entityTypeId: 2,
      id: 501,
      fields: { stageId: "EXECUTING" },
    });
  });

  it("moves a deal by id for staff", async () => {
    const { methods } = mockFetch([{ method: "crm.item.get", reply: () => ({ item: DEAL }) }, stages, update]);
    const res = await server.call("bitrix24_move_deal_stage", { deal_id: 501, stage: "Proposal sent" });
    expect(res.data.moved).toBe(true);
    expect(methods()).toContain("crm.item.update");
  });

  it("refuses a deal that is not the verified customer's", async () => {
    const { methods } = mockFetch([{ method: "crm.item.get", reply: () => ({ item: { ...DEAL, contactId: 99, contactIds: [99] } }) }, findAna]);
    const res = await server.call("bitrix24_move_deal_stage", { deal_id: 501, stage: "Negotiation" }, verified({ email: "ana@example.com" }));
    expect(res.data.code).toBe("PRECONDITION");
    expect(methods()).not.toContain("crm.item.update");
  });

  it("leaves won/lost to the team for customers, but lets staff do it", async () => {
    const { methods } = mockFetch([findAna, getAna, deals([DEAL]), stages, update]);
    const res = await server.call("bitrix24_move_deal_stage", { email: "ana@example.com", stage: "Deal won" }, verified({ email: "ana@example.com" }));
    expect(res.data.code).toBe("PRECONDITION");
    expect(methods()).not.toContain("crm.item.update");

    mockFetch([findAna, getAna, deals([DEAL]), stages, update]);
    const staff = await server.call("bitrix24_move_deal_stage", { email: "ana@example.com", stage: "Deal won" });
    expect(staff.data.moved).toBe(true);
  });

  it("refuses a closed deal for customers", async () => {
    const closed = { ...DEAL, stageId: "LOSE", stageSemanticId: "F", closed: "Y" };
    const { methods } = mockFetch([{ method: "crm.item.get", reply: () => ({ item: closed }) }, findAna, stages]);
    const res = await server.call("bitrix24_move_deal_stage", { deal_id: 501, stage: "New" }, verified({ email: "ana@example.com" }));
    expect(res.data.code).toBe("PRECONDITION");
    expect(methods()).not.toContain("crm.item.update");
  });

  it("asks which deal when the customer has several", async () => {
    mockFetch([findAna, getAna, deals([DEAL, { ...DEAL, id: 502, title: "Desks" }])]);
    const res = await server.call("bitrix24_move_deal_stage", { email: "ana@example.com", stage: "Negotiation" });
    expect(res.data.code).toBe("BAD_INPUT");
    expect(res.data.details.deals).toHaveLength(2);
  });

  it("returns the stage options for an unknown stage", async () => {
    const { methods } = mockFetch([findAna, getAna, deals([DEAL]), stages]);
    const res = await server.call("bitrix24_move_deal_stage", { email: "ana@example.com", stage: "Shipped" });
    expect(res.data.code).toBe("BAD_INPUT");
    expect(res.data.message).toMatch(/Proposal sent/);
    expect(methods()).not.toContain("crm.item.update");
  });

  it("is a no-op when the deal is already at that stage", async () => {
    const { methods } = mockFetch([findAna, getAna, deals([DEAL]), stages]);
    const res = await server.call("bitrix24_move_deal_stage", { email: "ana@example.com", stage: "New" });
    expect(res.data.moved).toBe(false);
    expect(methods()).not.toContain("crm.item.update");
  });

  it("maps a missing deal to NOT_FOUND", async () => {
    mockFetch([{ method: "crm.item.get", reply: () => ({ status: 400, body: { error: "NOT_FOUND", error_description: "Element not found" } }) }]);
    const res = await server.call("bitrix24_move_deal_stage", { deal_id: 9, stage: "New" });
    expect(res.data.code).toBe("NOT_FOUND");
  });
});

describe("bitrix24_list_pipeline_stages", () => {
  it("lists pipelines with their stages in order", async () => {
    mockFetch([pipelines, stages]);
    const res = await server.call("bitrix24_list_pipeline_stages", {}, NOBODY);
    expect(res.data.pipelines).toHaveLength(2);
    expect(res.data.pipelines[0].stages.map((s) => s.name)).toEqual(["New", "Proposal sent", "Negotiation", "Deal won", "Deal lost"]);
    expect(res.data.summary).toMatch(/General: New → Proposal sent/);
  });

  it("maps a missing CRM permission to SCOPE_MISSING", async () => {
    mockFetch([{ method: "crm.category.list", reply: () => ({ status: 401, body: { error: "insufficient_scope" } }) }]);
    const res = await server.call("bitrix24_list_pipeline_stages", {});
    expect(res.data.code).toBe("SCOPE_MISSING");
  });
});
