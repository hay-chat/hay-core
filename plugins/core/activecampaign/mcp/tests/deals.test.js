import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch, asVerified, AS_STAFF } = require("./harness");
const { account, accountRoutes, PIPELINES } = require("./fixtures");
const { registerDealTools } = require("../tools/deals");
const { resetCaches } = require("../lib/activecampaign");

process.env.ACTIVECAMPAIGN_API_URL = "https://acme.api-us1.com";
process.env.ACTIVECAMPAIGN_API_KEY = "test-key";

let server;
let state;
beforeEach(() => {
  resetCaches();
  state = account();
  server = createFakeServer();
  registerDealTools(server);
});

const writes = (calls) => calls.filter((c) => c.method !== "GET");
const err = (res) => JSON.parse(res.text);
const createRoute = {
  method: "POST",
  path: "/deals",
  reply: () => ({ status: 201, body: { deal: { id: "77" } } }),
};
/** The dashboard playground, acting on Ana's contact. */
const staffCall = (name, args) => server.call(name, { email: "ana@example.com", ...args }, AS_STAFF);
const updateRoute = {
  method: "PUT",
  path: /^\/deals\/\d+$/,
  reply: () => ({ status: 200, body: { deal: {} } }),
};

describe("activecampaign_create_deal", () => {
  it("opens a deal in the only pipeline's first stage, value in cents", async () => {
    const { calls } = mockFetch([...accountRoutes(state), createRoute]);
    const res = await staffCall("activecampaign_create_deal", {
      title: "Team plan, 20 seats",
      value: "1.200,50",
    });
    expect(writes(calls)[0].body).toEqual({
      deal: {
        title: "Team plan, 20 seats",
        value: 120050,
        currency: "usd",
        contact: "7",
        group: "1",
        stage: "1",
      },
    });
    expect(res.data).toMatchObject({
      created: true,
      deal: { id: "77", stage: "Lead", value: "$1,200.50" },
    });
  });

  it("returns the open deal with the same title instead of creating another", async () => {
    const { calls } = mockFetch([...accountRoutes(state), createRoute]);
    const res = await server.call("activecampaign_create_deal", { title: "annual plan" });
    expect(res.data.created).toBe(false);
    expect(res.data.deal.id).toBe("50");
    expect(writes(calls)).toHaveLength(0);
  });

  it("puts the deal in the named stage, with a currency code", async () => {
    const { calls } = mockFetch([...accountRoutes(state), createRoute]);
    await staffCall("activecampaign_create_deal", {
      title: "Demo",
      stage: "demo",
      currency: "brl",
      value: 300,
    });
    expect(writes(calls)[0].body.deal).toMatchObject({ stage: "2", currency: "brl", value: 30000 });
  });

  it("refuses an unknown stage and lists the pipeline's stages", async () => {
    const { calls } = mockFetch([...accountRoutes(state), createRoute]);
    const res = await staffCall("activecampaign_create_deal", { title: "Demo", stage: "Won" });
    expect(err(res).code).toBe("NOT_FOUND");
    expect(err(res).message).toContain("Lead, Demo scheduled, Proposal");
    expect(writes(calls)).toHaveLength(0);
  });

  it("assigns the API user when the pipeline does not auto-assign", async () => {
    state.pipelines = PIPELINES.map((p) => ({ ...p, autoassign: "0" }));
    const { calls } = mockFetch([...accountRoutes(state), createRoute]);
    await server.call("activecampaign_create_deal", { title: "New" });
    expect(writes(calls)[0].body.deal.owner).toBe("3");
  });

  it("creates the contact first for a new email", async () => {
    const { calls } = mockFetch([
      ...accountRoutes(state),
      {
        method: "POST",
        path: "/contact/sync",
        reply: () => ({ status: 201, body: { contact: { id: "99" } } }),
      },
      createRoute,
    ]);
    const res = await server.call(
      "activecampaign_create_deal",
      { title: "Quote" },
      asVerified("new@example.com"),
    );
    expect(writes(calls).map((c) => c.path)).toEqual(["/contact/sync", "/deals"]);
    expect(writes(calls)[1].body.deal.contact).toBe("99");
    expect(res.data.created).toBe(true);
  });

  it("rejects an amount it cannot read", async () => {
    const { calls } = mockFetch([...accountRoutes(state), createRoute]);
    const res = await staffCall("activecampaign_create_deal", { title: "X", value: "lots" });
    expect(err(res).code).toBe("BAD_INPUT");
    expect(writes(calls)).toHaveLength(0);
  });

  it("starts a customer's deal at the first stage with no value, whatever they ask", async () => {
    const { calls } = mockFetch([...accountRoutes(state), createRoute]);
    const res = await server.call("activecampaign_create_deal", {
      title: "Demo",
      stage: "Proposal",
      value: 1,
    });
    expect(writes(calls)[0].body.deal).toMatchObject({ stage: "1", value: 0 });
    expect(res.data.ignored).toEqual(["stage", "value"]);
    expect(res.data.summary).toContain("the sales team sets those");
  });

  it("relays a missing required custom field", async () => {
    mockFetch([
      ...accountRoutes(state),
      {
        method: "POST",
        path: "/deals",
        reply: () => ({
          status: 422,
          body: {
            errors: [{ title: "Required custom field missing", detail: "Seats is required" }],
          },
        }),
      },
    ]);
    const res = await server.call("activecampaign_create_deal", { title: "New" });
    expect(err(res).code).toBe("BAD_INPUT");
    expect(err(res).message).toContain("Seats is required");
  });
});

describe("activecampaign_move_deal_stage", () => {
  it("moves the only open deal, sending pipeline and stage", async () => {
    const { calls } = mockFetch([...accountRoutes(state), updateRoute]);
    const res = await staffCall("activecampaign_move_deal_stage", { stage: "Demo scheduled" });
    const put = writes(calls)[0];
    expect(put.path).toBe("/deals/50");
    expect(put.body).toEqual({ deal: { group: "1", stage: "2" } });
    expect(res.data.summary).toBe(
      'Moved the deal "Annual plan" from Lead to Demo scheduled (Sales).',
    );
  });

  it("does nothing when the deal is already in that stage", async () => {
    const { calls } = mockFetch([...accountRoutes(state), updateRoute]);
    const res = await staffCall("activecampaign_move_deal_stage", {
      deal: "Annual plan",
      stage: "lead",
    });
    expect(res.data.moved).toBe(false);
    expect(writes(calls)).toHaveLength(0);
  });

  it("does not move a won deal", async () => {
    const { calls } = mockFetch([...accountRoutes(state), updateRoute]);
    const res = await staffCall("activecampaign_move_deal_stage", {
      deal: "Pilot",
      stage: "Lead",
    });
    expect(err(res).code).toBe("PRECONDITION");
    expect(writes(calls)).toHaveLength(0);
  });

  it("refuses a customer before any request: moving a deal is the sales team's call", async () => {
    const { calls } = mockFetch([...accountRoutes(state), updateRoute]);
    const res = await server.call("activecampaign_move_deal_stage", { stage: "Proposal" });
    expect(err(res).code).toBe("PRECONDITION");
    expect(err(res).message).toContain("activecampaign_add_note");
    expect(calls).toHaveLength(0);
  });

  it("only moves the contact's own deals", async () => {
    const { calls } = mockFetch([...accountRoutes(state), updateRoute]);
    const res = await staffCall("activecampaign_move_deal_stage", { deal: "123", stage: "Lead" });
    expect(err(res).code).toBe("NOT_FOUND");
    expect(writes(calls)).toHaveLength(0);
  });

  it("asks which deal when there are several open", async () => {
    state.deals.push({
      id: "52",
      title: "Add-on",
      value: "0",
      currency: "usd",
      group: "1",
      stage: "1",
      status: "0",
    });
    mockFetch([...accountRoutes(state), updateRoute]);
    const res = await staffCall("activecampaign_move_deal_stage", { stage: "Proposal" });
    expect(err(res).code).toBe("BAD_INPUT");
    expect(err(res).message).toContain("Annual plan, Add-on");
  });

  it("maps a missing deals permission to SCOPE_MISSING", async () => {
    mockFetch([
      ...accountRoutes(state),
      { method: "PUT", path: /^\/deals\/\d+$/, reply: () => ({ status: 403, body: {} }) },
    ]);
    const res = await staffCall("activecampaign_move_deal_stage", { stage: "Proposal" });
    expect(err(res).code).toBe("SCOPE_MISSING");
  });
});
