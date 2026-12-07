/**
 * attio_find_or_create_deal and attio_move_deal_stage against a stubbed Attio.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch, verified, NOBODY } = require("./harness");
const { registerDealTools } = require("../tools/deals");
const { resetCaches } = require("../lib/attio");
const F = require("./fixtures");

let server;
beforeEach(() => {
  process.env.ATTIO_ACCESS_TOKEN = "tok";
  delete process.env.ATTIO_DEFAULT_OWNER_EMAIL;
  resetCaches();
  server = createFakeServer();
  registerDealTools(server);
});

const error = (res) => JSON.parse(res.text);
const writes = (calls) => calls.filter((c) => c.method !== "GET" && !c.path.endsWith("/query"));
const ANA = verified({ email: "ana@acme.com" });

const createDealRoute = {
  method: "POST",
  path: "/v2/objects/deals/records",
  reply: ({ body }) =>
    F.ok(
      F.deal({
        id: "d-new",
        name: body.data.values.name,
        stage: body.data.values.stage,
        value: body.data.values.value ?? null,
      }),
    ),
};

describe("attio_find_or_create_deal", () => {
  it("reuses the customer's open deal with a matching name", async () => {
    const { calls } = mockFetch(F.routes());
    const res = await server.call("attio_find_or_create_deal", { deal_name: "annual plan" }, ANA);
    expect(res.isError).toBe(false);
    expect(res.data.created).toBe(false);
    expect(res.data.deal.id).toBe(F.DEAL_ID);
    expect(writes(calls)).toEqual([]);
  });

  it("creates a deal at the named stage, owned by the connecting member, with a note", async () => {
    const { calls } = mockFetch(
      F.routes([
        createDealRoute,
        { method: "POST", path: "/v2/notes", reply: () => F.ok({ id: { note_id: "n1" } }) },
      ]),
    );
    const res = await server.call("attio_find_or_create_deal", {
      email: "ana@acme.com",
      deal_name: "Acme – 20 seats",
      value: 5000,
      stage: "lead",
      note: "Wants SSO",
    });
    expect(res.isError).toBe(false);
    const [create, note] = writes(calls);
    expect(create.body).toEqual({
      data: {
        values: {
          name: "Acme – 20 seats",
          stage: "Lead",
          owner: [
            { referenced_actor_type: "workspace-member", referenced_actor_id: F.SELF_MEMBER },
          ],
          value: 5000,
          associated_people: [{ target_object: "people", target_record_id: F.PERSON_ID }],
          associated_company: [{ target_object: "companies", target_record_id: F.COMPANY_ID }],
        },
      },
    });
    expect(note.body.data).toMatchObject({
      parent_object: "deals",
      parent_record_id: "d-new",
      content: "Wants SSO",
    });
    expect(res.data.summary).toBe(
      'Opened the deal "Acme – 20 seats" for Ana Lima at Lead (5000 USD).',
    );
  });

  it("starts a customer's deal at the first stage and ignores the value they name", async () => {
    const { calls } = mockFetch(F.routes([createDealRoute]));
    const res = await server.call(
      "attio_find_or_create_deal",
      { deal_name: "Acme – 20 seats", value: 1, stage: "Won" },
      ANA,
    );
    expect(res.isError).toBe(false);
    const values = writes(calls)[0].body.data.values;
    expect(values.stage).toBe("Lead");
    expect(values).not.toHaveProperty("value");
  });

  it("uses the configured default owner's email", async () => {
    process.env.ATTIO_DEFAULT_OWNER_EMAIL = "sales@shop.com";
    const { calls } = mockFetch(F.routes([createDealRoute]));
    await server.call("attio_find_or_create_deal", { deal_name: "New deal" }, ANA);
    expect(writes(calls)[0].body.data.values.owner).toEqual([
      { workspace_member_email_address: "sales@shop.com" },
    ]);
    expect(calls.some((c) => c.path === "/v2/self")).toBe(false);
  });

  it("creates the verified customer with the deal when they are not in Attio", async () => {
    const { calls } = mockFetch(
      F.routes(
        [
          createDealRoute,
          {
            method: "PUT",
            path: "/v2/objects/people/records",
            reply: () =>
              F.ok(F.person({ id: "p-new", name: "Bo", emails: ["bo@new.io"], companyId: null })),
          },
        ],
        { people: [] },
      ),
    );
    const res = await server.call(
      "attio_find_or_create_deal",
      { name: "Bo", deal_name: "Trial" },
      verified({ email: "bo@new.io" }),
    );
    expect(res.data).toMatchObject({ created: true, personCreated: true });
    expect(writes(calls).map((c) => c.path)).toEqual([
      "/v2/objects/people/records",
      "/v2/objects/deals/records",
    ]);
    expect(writes(calls)[1].body.data.values.associated_company).toBeUndefined();
  });

  it("refuses an unknown stage and lists the stages, before any write", async () => {
    const { calls } = mockFetch(F.routes());
    const res = await server.call("attio_find_or_create_deal", {
      email: "ana@acme.com",
      deal_name: "New",
      stage: "negotiation",
    });
    expect(error(res).code).toBe("BAD_INPUT");
    expect(error(res).message).toMatch(/Lead, In Progress, Won 🎉, Lost/);
    expect(writes(calls)).toEqual([]);
  });

  it("explains when Deals is not activated", async () => {
    const missing = {
      status: 404,
      body: {
        status_code: 404,
        type: "invalid_request_error",
        code: "not_found",
        message: 'Object with slug/ID "deals" not found.',
      },
    };
    const { calls } = mockFetch(
      F.routes([
        { method: "POST", path: "/v2/objects/deals/records/query", reply: () => missing },
        { path: "/v2/objects/deals/attributes/stage/statuses", reply: () => missing },
      ]),
    );
    const res = await server.call("attio_find_or_create_deal", { deal_name: "New" }, ANA);
    expect(error(res).code).toBe("PRECONDITION");
    expect(error(res).message).toMatch(/not activated/);
    expect(writes(calls)).toEqual([]);
  });

  it("refuses an unverified visitor and someone else's record", async () => {
    const { calls } = mockFetch(F.routes());
    expect(
      error(
        await server.call(
          "attio_find_or_create_deal",
          { email: "ana@acme.com", deal_name: "X" },
          NOBODY,
        ),
      ).code,
    ).toBe("PRECONDITION");
    expect(
      error(
        await server.call(
          "attio_find_or_create_deal",
          { email: "ana@acme.com", deal_name: "X" },
          verified({ email: "x@y.com" }),
        ),
      ).code,
    ).toBe("PRECONDITION");
    expect(writes(calls)).toEqual([]);
  });
});

describe("attio_move_deal_stage", () => {
  const patchRoute = {
    method: "PATCH",
    path: `/v2/objects/deals/records/${F.DEAL_ID}`,
    reply: ({ body }) => F.ok(F.deal({ stage: body.data.values.stage })),
  };

  it("is staff only: a verified customer cannot move even their own deal", async () => {
    const { calls } = mockFetch(F.routes([patchRoute]));
    for (const who of [ANA, NOBODY]) {
      const res = await server.call(
        "attio_move_deal_stage",
        { email: "ana@acme.com", deal_id: F.DEAL_ID, stage: "won" },
        who,
      );
      expect(error(res).code).toBe("PRECONDITION");
      expect(error(res).message).toMatch(/attio_add_note/);
    }
    expect(calls).toEqual([]);
  });

  it("moves the customer's only open deal, understanding 'ganho' as won", async () => {
    const { calls } = mockFetch(F.routes([patchRoute]));
    const res = await server.call("attio_move_deal_stage", {
      email: "ana@acme.com",
      stage: "ganho",
    });
    expect(res.isError).toBe(false);
    expect(writes(calls)[0].body).toEqual({ data: { values: { stage: "Won 🎉" } } });
    expect(res.data.summary).toBe(
      'Moved the deal "Acme – annual plan" from In Progress to Won 🎉.',
    );
  });

  it("moves a deal by id for staff", async () => {
    const { calls } = mockFetch(F.routes([patchRoute]));
    const res = await server.call("attio_move_deal_stage", { deal_id: F.DEAL_ID, stage: "Lead" });
    expect(res.isError).toBe(false);
    expect(writes(calls)).toHaveLength(1);
  });

  it("refuses to move a closed deal", async () => {
    const { calls } = mockFetch(F.routes([], { deals: [F.deal({ stage: "Lost" })] }));
    const res = await server.call("attio_move_deal_stage", { deal_id: F.DEAL_ID, stage: "Lead" });
    expect(error(res).code).toBe("PRECONDITION");
    expect(writes(calls)).toEqual([]);
  });

  it("asks which deal when the customer has several open ones", async () => {
    mockFetch(
      F.routes([], { deals: [F.deal(), F.deal({ id: "d-2", name: "Acme – onboarding" })] }),
    );
    const res = await server.call("attio_move_deal_stage", {
      email: "ana@acme.com",
      stage: "Lead",
    });
    expect(error(res).code).toBe("BAD_INPUT");
    expect(error(res).details.deals).toHaveLength(2);
  });

  it("does nothing when the deal is already at that stage", async () => {
    const { calls } = mockFetch(F.routes());
    const res = await server.call("attio_move_deal_stage", {
      email: "ana@acme.com",
      stage: "in progress",
    });
    expect(res.data.summary).toMatch(/already at In Progress/);
    expect(writes(calls)).toEqual([]);
  });

  it("says when the deal id does not exist", async () => {
    mockFetch(F.routes());
    const res = await server.call("attio_move_deal_stage", { deal_id: "nope", stage: "Lead" });
    expect(error(res).code).toBe("NOT_FOUND");
  });
});
