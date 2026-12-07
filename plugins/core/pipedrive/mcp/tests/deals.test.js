/**
 * pipedrive_find_or_create_deal and pipedrive_move_deal_stage against a stubbed
 * Pipedrive: requests in order, reuse instead of duplicates, refusals.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch, verified, NOBODY } = require("./harness");
const { registerDealTools } = require("../tools/deals");
const { resetCaches } = require("../lib/pipedrive");
const F = require("./fixtures");

let server;
beforeEach(() => {
  process.env.PIPEDRIVE_API_BASE = "https://acme.pipedrive.com";
  process.env.PIPEDRIVE_ACCESS_TOKEN = "tok";
  resetCaches();
  server = createFakeServer();
  registerDealTools(server);
});

const error = (res) => JSON.parse(res.text);
const writes = (calls) => calls.filter((c) => c.method !== "GET");

const createDealRoute = {
  method: "POST",
  path: "/api/v2/deals",
  reply: ({ body }) => F.ok(F.deal({ id: 200, ...body, currency: body.currency ?? "EUR" })),
};
const noteRoute = {
  method: "POST",
  path: "/api/v1/notes",
  reply: ({ body }) => F.ok({ id: 9, ...body }),
};

describe("pipedrive_find_or_create_deal", () => {
  it("reuses the customer's open deal with a matching title instead of duplicating it", async () => {
    const { calls } = mockFetch(F.accountRoutes([createDealRoute]));
    const res = await server.call(
      "pipedrive_find_or_create_deal",
      { title: "annual plan" },
      verified({ email: "ana@acme.com" }),
    );
    expect(res.isError).toBe(false);
    expect(res.data.created).toBe(false);
    expect(res.data.deal).toMatchObject({ id: 100, stage: "Qualified" });
    expect(writes(calls)).toEqual([]);
  });

  it("creates a deal in the named pipeline and stage, linked to the person's organization, with a note", async () => {
    const { calls } = mockFetch(F.accountRoutes([createDealRoute, noteRoute]));
    const res = await server.call("pipedrive_find_or_create_deal", {
      email: "ana@acme.com",
      title: "Acme – onboarding package",
      value: 800,
      currency: "eur",
      stage: "proposal",
      expected_close_date: "31/01/2027",
      note: "Asked for onboarding <for 20 people>",
    });
    expect(res.isError).toBe(false);
    expect(writes(calls).map((c) => [c.path, c.body])).toEqual([
      [
        "/api/v2/deals",
        {
          title: "Acme – onboarding package",
          person_id: 1,
          org_id: 10,
          pipeline_id: 1,
          stage_id: 12,
          value: 800,
          currency: "EUR",
          expected_close_date: "2027-01-31",
        },
      ],
      [
        "/api/v1/notes",
        { content: "<p>Asked for onboarding &lt;for 20 people&gt;</p>", deal_id: 200 },
      ],
    ]);
    expect(res.data.summary).toBe(
      'Opened the deal "Acme – onboarding package" for Ana Lima in Sales → Proposal made (800 EUR).',
    );
  });

  it("defaults to the main pipeline's first stage", async () => {
    const { calls } = mockFetch(
      F.accountRoutes([createDealRoute, { path: "/api/v2/deals", reply: () => F.ok([]) }]),
    );
    await server.call("pipedrive_find_or_create_deal", { email: "ana@acme.com", title: "Renewal" });
    expect(writes(calls)[0].body).toMatchObject({ pipeline_id: 1, stage_id: 11 });
  });

  it("creates the contact first when a verified customer is not in Pipedrive yet", async () => {
    const { calls } = mockFetch(
      F.accountRoutes([
        createDealRoute,
        {
          method: "POST",
          path: "/api/v2/persons",
          reply: ({ body }) =>
            F.ok(F.person({ id: 77, name: body.name, org_id: null, emails: body.emails })),
        },
      ]),
    );
    const res = await server.call(
      "pipedrive_find_or_create_deal",
      { name: "Bo Silva", title: "Starter plan" },
      verified({ email: "bo@new.io" }),
    );
    expect(res.data.personCreated).toBe(true);
    expect(writes(calls).map((c) => c.path)).toEqual(["/api/v2/persons", "/api/v2/deals"]);
    expect(writes(calls)[0].body.emails).toEqual([{ value: "bo@new.io", primary: true }]);
    expect(writes(calls)[1].body.person_id).toBe(77);
  });

  it("asks which pipeline when the name matches none, without creating anything", async () => {
    const { calls } = mockFetch(
      F.accountRoutes([createDealRoute, { path: "/api/v2/deals", reply: () => F.ok([]) }]),
    );
    const res = await server.call("pipedrive_find_or_create_deal", {
      email: "ana@acme.com",
      title: "Renewal",
      pipeline: "Enterprise",
    });
    expect(error(res).code).toBe("BAD_INPUT");
    expect(error(res).message).toMatch(/Pipelines: Sales, Partners/);
    expect(writes(calls)).toEqual([]);
  });

  it("ignores the value and stage a verified customer names: first stage, no value", async () => {
    const { calls } = mockFetch(
      F.accountRoutes([createDealRoute, { path: "/api/v2/deals", reply: () => F.ok([]) }]),
    );
    const res = await server.call(
      "pipedrive_find_or_create_deal",
      { title: "Renewal", value: 1, currency: "EUR", stage: "Negotiations started" },
      verified({ email: "ana@acme.com" }),
    );
    expect(res.isError).toBe(false);
    const body = writes(calls)[0].body;
    expect(body).toMatchObject({ pipeline_id: 1, stage_id: 11 });
    expect(body).not.toHaveProperty("value");
    expect(body).not.toHaveProperty("currency");
  });

  it("is refused for an unverified visitor, who gets pointed at leads", async () => {
    const { calls } = mockFetch(F.accountRoutes([createDealRoute]));
    const res = await server.call(
      "pipedrive_find_or_create_deal",
      { email: "ana@acme.com", title: "Anything" },
      NOBODY,
    );
    expect(error(res).code).toBe("PRECONDITION");
    expect(error(res).message).toMatch(/pipedrive_create_lead/);
    expect(calls).toEqual([]);
  });

  it("reports a deal creation that timed out as OUTCOME_UNKNOWN", async () => {
    mockFetch(
      F.accountRoutes([
        { path: "/api/v2/deals", reply: () => F.ok([]) },
        {
          method: "POST",
          path: "/api/v2/deals",
          reply: () => ({ status: 500, body: { success: false } }),
        },
      ]),
    );
    const res = await server.call("pipedrive_find_or_create_deal", {
      email: "ana@acme.com",
      title: "Renewal",
    });
    expect(error(res).code).toBe("OUTCOME_UNKNOWN");
  });
});

describe("pipedrive_move_deal_stage", () => {
  const patchRoute = {
    method: "PATCH",
    path: `/api/v2/deals/${F.DEAL_ID}`,
    reply: ({ body }) => F.ok(F.deal(body)),
  };

  it("moves the customer's only open deal to a stage named loosely", async () => {
    const { calls } = mockFetch(F.accountRoutes([patchRoute]));
    const res = await server.call("pipedrive_move_deal_stage", {
      email: "ana@acme.com",
      stage: "negotiation",
    });
    expect(res.isError).toBe(false);
    expect(writes(calls).map((c) => [c.method, c.path, c.body])).toEqual([
      ["PATCH", "/api/v2/deals/100", { stage_id: 13 }],
    ]);
    expect(res.data.summary).toBe(
      'Moved the deal "Acme – annual plan" from Qualified to Negotiations started.',
    );
  });

  it("marks a deal lost with the reason", async () => {
    const { calls } = mockFetch(F.accountRoutes([patchRoute]));
    const res = await server.call("pipedrive_move_deal_stage", {
      deal_id: 100,
      stage: "Perdido",
      lost_reason: "Chose a competitor",
    });
    expect(writes(calls)[0].body).toEqual({ status: "lost", lost_reason: "Chose a competitor" });
    expect(res.data.summary).toBe(
      'Marked the deal "Acme – annual plan" as lost (Chose a competitor).',
    );
  });

  it("does nothing when the deal is already in that stage", async () => {
    const { calls } = mockFetch(F.accountRoutes([patchRoute]));
    const res = await server.call("pipedrive_move_deal_stage", {
      deal_id: 100,
      stage: "qualified",
    });
    expect(res.data.summary).toMatch(/already in Qualified/);
    expect(writes(calls)).toEqual([]);
  });

  it("names the pipeline's stages when the stage is unknown", async () => {
    const { calls } = mockFetch(F.accountRoutes([patchRoute]));
    const res = await server.call("pipedrive_move_deal_stage", {
      deal_id: 100,
      stage: "Intro call",
    });
    expect(error(res).code).toBe("BAD_INPUT");
    expect(error(res).message).toMatch(/Stages: Qualified, Proposal made, Negotiations started/);
    expect(writes(calls)).toEqual([]);
  });

  it("refuses to move a deal that is already won", async () => {
    mockFetch(
      F.accountRoutes([
        { path: `/api/v2/deals/${F.DEAL_ID}`, reply: () => F.ok(F.deal({ status: "won" })) },
      ]),
    );
    const res = await server.call("pipedrive_move_deal_stage", {
      deal_id: 100,
      stage: "Proposal made",
    });
    expect(error(res).code).toBe("PRECONDITION");
  });

  it.each([
    ["won", { deal_id: 100, stage: "won" }],
    ["lost", { stage: "lost", lost_reason: "too expensive" }],
    ["a stage move", { stage: "negotiation" }],
  ])("refuses %s for the verified customer on their own deal: staff only", async (_, args) => {
    const { calls } = mockFetch(F.accountRoutes([patchRoute]));
    const res = await server.call(
      "pipedrive_move_deal_stage",
      args,
      verified({ email: "ana@acme.com" }),
    );
    expect(error(res).code).toBe("PRECONDITION");
    expect(error(res).message).toMatch(/Only the sales team/);
    expect(calls).toEqual([]);
  });

  it("refuses an unverified visitor without any request", async () => {
    const { calls } = mockFetch(F.accountRoutes([patchRoute]));
    const res = await server.call(
      "pipedrive_move_deal_stage",
      { deal_id: 100, stage: "won" },
      NOBODY,
    );
    expect(error(res).code).toBe("PRECONDITION");
    expect(calls).toEqual([]);
  });

  it("asks which deal when the customer has several open ones", async () => {
    mockFetch(
      F.accountRoutes([
        patchRoute,
        {
          path: "/api/v2/deals",
          reply: () => F.ok([F.deal(), F.deal({ id: 101, title: "Acme – training" })]),
        },
      ]),
    );
    const res = await server.call("pipedrive_move_deal_stage", {
      email: "ana@acme.com",
      stage: "won",
    });
    expect(error(res).code).toBe("BAD_INPUT");
    expect(error(res).details.deals).toHaveLength(2);
  });

  it("says when the deal id does not exist", async () => {
    mockFetch(
      F.accountRoutes([
        {
          path: "/api/v2/deals/999",
          reply: () => ({ status: 404, body: { success: false, error: "Entity was not found" } }),
        },
      ]),
    );
    const res = await server.call("pipedrive_move_deal_stage", { deal_id: 999, stage: "won" });
    expect(error(res)).toMatchObject({
      code: "NOT_FOUND",
      message: "No Pipedrive deal has the id 999.",
    });
  });
});
