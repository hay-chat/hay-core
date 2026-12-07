/**
 * kommo_list_pipelines, kommo_create_lead and kommo_move_lead_stage against a
 * stubbed Kommo.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch, verified, NOBODY } = require("./harness");
const { registerLeadTools } = require("../tools/leads");
const { resetCaches } = require("../lib/kommo");
const F = require("./fixtures");

let server;
beforeEach(() => {
  process.env.KOMMO_API_BASE = "https://acme.kommo.com";
  process.env.KOMMO_ACCESS_TOKEN = "tok";
  resetCaches();
  server = createFakeServer();
  registerLeadTools(server);
});

const error = (res) => JSON.parse(res.text);
const writes = (calls) => calls.filter((c) => c.method !== "GET");

describe("kommo_list_pipelines", () => {
  it("lists live pipelines, main first, with their working stages", async () => {
    const { calls } = mockFetch(F.accountRoutes());
    const res = await server.call("kommo_list_pipelines", {}, NOBODY);
    expect(res.isError).toBe(false);
    expect(res.data.pipelines).toEqual([
      {
        id: F.PIPELINE_ID,
        name: "Sales",
        main: true,
        stages: ["Initial contact", "Proposal sent"],
      },
      { id: 7000, name: "Partners", stages: ["New partner"] },
    ]);
    expect(res.data.summary).toBe(
      "2 pipelines: Sales (Initial contact → Proposal sent); Partners (New partner).",
    );
    expect(writes(calls)).toEqual([]);
  });

  it("caches pipelines between calls", async () => {
    const { calls } = mockFetch(F.accountRoutes());
    await server.call("kommo_list_pipelines", {});
    await server.call("kommo_list_pipelines", {});
    expect(calls.filter((c) => c.path === "/api/v4/leads/pipelines")).toHaveLength(1);
  });

  it("maps a rate limit to RATE_LIMITED after retrying", async () => {
    mockFetch([
      { path: "/api/v4/leads/pipelines", reply: () => ({ status: 429, body: "" }) },
      { path: "/api/v4/account", reply: () => F.account() },
    ]);
    const res = await server.call("kommo_list_pipelines", {});
    expect(error(res).code).toBe("RATE_LIMITED");
  }, 20000);
});

describe("kommo_create_lead", () => {
  it("creates a contact, the lead in the main pipeline's first stage and a note, for a new visitor", async () => {
    const { calls } = mockFetch(F.accountRoutes());
    const res = await server.call(
      "kommo_create_lead",
      {
        email: "Joao@Loja.com.br",
        phone: "+55 21 99999-0000",
        name: "João Souza",
        summary: "Wants a quote for 20 seats.",
        price: 5000.4,
      },
      NOBODY,
    );
    expect(res.isError).toBe(false);
    const posts = writes(calls);
    expect(posts.map((c) => `${c.method} ${c.path}`)).toEqual([
      "POST /api/v4/contacts",
      "POST /api/v4/leads",
      "POST /api/v4/leads/notes",
    ]);
    expect(posts[0].body).toEqual([
      {
        name: "João Souza",
        custom_fields_values: [
          { field_code: "EMAIL", values: [{ value: "joao@loja.com.br", enum_code: "WORK" }] },
          { field_code: "PHONE", values: [{ value: "+55 21 99999-0000", enum_code: "WORK" }] },
        ],
      },
    ]);
    expect(posts[1].body).toEqual([
      {
        name: "João Souza – chat",
        pipeline_id: F.PIPELINE_ID,
        status_id: F.STAGE.initial,
        _embedded: { contacts: [{ id: 2, is_main: true }] },
      },
    ]);
    expect(posts[2].body).toEqual([
      {
        entity_id: 200,
        note_type: "common",
        params: { text: "[Unverified chat input] Wants a quote for 20 seats." },
      },
    ]);
    expect(res.data).toEqual({
      created: true,
      lead: { id: 200, name: "João Souza – chat" },
      summary:
        'Created the lead "João Souza – chat" in Sales → Initial contact. The team will see it in Kommo.',
    });
  });

  it("takes the stage and price of a new lead from staff", async () => {
    const { calls } = mockFetch(F.accountRoutes());
    await server.call("kommo_create_lead", {
      email: "new@visitor.com",
      summary: "Quote for 20 seats.",
      stage: "proposal",
      price: 5000.4,
    });
    expect(writes(calls).find((c) => c.path === "/api/v4/leads").body[0]).toMatchObject({
      status_id: F.STAGE.proposal,
      price: 5000,
    });
  });

  it("starts a verified customer's lead in the first stage, ignoring stage and price", async () => {
    const { calls } = mockFetch(F.accountRoutes());
    await server.call(
      "kommo_create_lead",
      { email: "ana@acme.com", title: "Big order", summary: "x", stage: "proposal", price: 1 },
      verified({ email: "ana@acme.com" }),
    );
    const body = writes(calls).find((c) => c.path === "/api/v4/leads").body[0];
    expect(body.status_id).toBe(F.STAGE.initial);
    expect(body).not.toHaveProperty("price");
  });

  it("links an existing contact without revealing them to an unverified visitor", async () => {
    const { calls } = mockFetch(F.accountRoutes());
    const res = await server.call(
      "kommo_create_lead",
      {
        email: "ana@acme.com",
        title: "Upgrade",
        summary: "Asked about upgrading.",
        stage: "proposal",
      },
      NOBODY,
    );
    expect(res.isError).toBe(false);
    const leadPost = writes(calls).find((c) => c.path === "/api/v4/leads");
    expect(leadPost.body[0]).toMatchObject({
      name: "Upgrade",
      status_id: F.STAGE.initial,
      _embedded: { contacts: [{ id: F.ANA_ID, is_main: true }] },
    });
    expect(writes(calls).some((c) => c.path === "/api/v4/contacts")).toBe(false);
    // Same answer shape as for a brand-new visitor: nothing about Ana is revealed.
    expect(res.data).toEqual({
      created: true,
      lead: { id: 200, name: "Upgrade" },
      summary:
        'Created the lead "Upgrade" in Sales → Initial contact. The team will see it in Kommo.',
    });
    expect(res.text).not.toMatch(/Ana Lima/);
  });

  it("reuses the contact's open lead with the same name instead of a duplicate", async () => {
    const { calls } = mockFetch(F.accountRoutes());
    const res = await server.call(
      "kommo_create_lead",
      { email: "ana@acme.com", title: "acme – annual plan", summary: "Wants SSO too." },
      verified({ email: "ana@acme.com" }),
    );
    expect(res.data.created).toBe(false);
    expect(writes(calls).map((c) => c.path)).toEqual(["/api/v4/leads/notes"]);
    expect(writes(calls)[0].body[0].entity_id).toBe(F.OPEN_LEAD_ID);
    expect(res.data.summary).toMatch(/^Added the request to the open lead "Acme – annual plan"/);
  });

  it("refuses an unknown stage before writing anything, listing the stages", async () => {
    const { calls } = mockFetch(F.accountRoutes());
    const res = await server.call("kommo_create_lead", {
      email: "new@visitor.com",
      summary: "x",
      stage: "negotiation",
    });
    expect(error(res).code).toBe("BAD_INPUT");
    expect(error(res).message).toMatch(/Initial contact, Proposal sent/);
    expect(writes(calls)).toEqual([]);
  });

  it("will not create a lead directly as won", async () => {
    const { calls } = mockFetch(F.accountRoutes());
    const res = await server.call("kommo_create_lead", {
      email: "new@visitor.com",
      summary: "x",
      stage: "Closed - won",
    });
    expect(error(res).code).toBe("BAD_INPUT");
    expect(writes(calls)).toEqual([]);
  });

  it("needs a summary and an email or phone", async () => {
    const { calls } = mockFetch(F.accountRoutes());
    expect(
      error(await server.call("kommo_create_lead", { email: "a@b.co", summary: " " })).code,
    ).toBe("BAD_INPUT");
    expect(error(await server.call("kommo_create_lead", { summary: "x" })).code).toBe("BAD_INPUT");
    expect(writes(calls)).toEqual([]);
  });

  it("keeps the lead and warns when the note fails", async () => {
    mockFetch(
      F.accountRoutes({
        extra: [
          {
            method: "POST",
            path: "/api/v4/leads/notes",
            reply: () => ({ status: 400, body: { title: "Bad Request", detail: "Bad note" } }),
          },
        ],
      }),
    );
    const res = await server.call("kommo_create_lead", { email: "new@visitor.com", summary: "x" });
    expect(res.isError).toBe(false);
    expect(res.data.lead.id).toBe(200);
    expect(res.data.warning).toMatch(/kommo_add_note/);
  });

  it("reports OUTCOME_UNKNOWN when Kommo fails while creating the lead", async () => {
    let leadPosts = 0;
    mockFetch(
      F.accountRoutes({
        extra: [
          {
            method: "POST",
            path: "/api/v4/leads",
            reply: () => {
              leadPosts += 1;
              return { status: 502, body: "" };
            },
          },
        ],
      }),
    );
    const res = await server.call("kommo_create_lead", { email: "ana@acme.com", summary: "x" });
    expect(error(res).code).toBe("OUTCOME_UNKNOWN");
    expect(leadPosts).toBe(1);
  });
});

describe("kommo_move_lead_stage", () => {
  it("moves the contact's only open lead to a stage by name, for staff", async () => {
    const { calls } = mockFetch(F.accountRoutes());
    const res = await server.call("kommo_move_lead_stage", {
      email: "ana@acme.com",
      stage: "proposal sent",
    });
    expect(res.isError).toBe(false);
    const patch = writes(calls);
    expect(patch).toHaveLength(1);
    expect(patch[0].path).toBe(`/api/v4/leads/${F.OPEN_LEAD_ID}`);
    expect(patch[0].body).toEqual({ status_id: F.STAGE.proposal, pipeline_id: F.PIPELINE_ID });
    expect(res.data.summary).toBe(
      'Moved the lead "Acme – annual plan" from Initial contact to Proposal sent.',
    );
  });

  it("is staff only: a verified customer cannot move or close even their own lead", async () => {
    const { calls } = mockFetch(F.accountRoutes());
    for (const stage of ["proposal sent", "won"]) {
      const res = await server.call(
        "kommo_move_lead_stage",
        { email: "ana@acme.com", lead_id: F.OPEN_LEAD_ID, stage },
        verified({ email: "ana@acme.com" }),
      );
      expect(error(res).code).toBe("PRECONDITION");
      expect(error(res).message).toMatch(/kommo_add_note/);
    }
    expect(calls).toEqual([]);
  });

  it("closes a lead as won from a Portuguese word", async () => {
    const { calls } = mockFetch(F.accountRoutes());
    const res = await server.call("kommo_move_lead_stage", {
      lead_id: F.OPEN_LEAD_ID,
      stage: "Ganho",
    });
    expect(writes(calls)[0].body).toEqual({ status_id: 142 });
    expect(res.data.lead.status).toBe("won");
    expect(res.data.summary).toBe('Closed the lead "Acme – annual plan" as won.');
  });

  it("moves a lead to another pipeline", async () => {
    const { calls } = mockFetch(F.accountRoutes());
    const res = await server.call("kommo_move_lead_stage", {
      lead_id: F.OPEN_LEAD_ID,
      pipeline: "partners",
      stage: "new partner",
    });
    expect(writes(calls)[0].body).toEqual({ status_id: 7001, pipeline_id: 7000 });
    expect(res.data.summary).toMatch(/in Partners\.$/);
  });

  it("does nothing when the lead is already in that stage", async () => {
    const { calls } = mockFetch(F.accountRoutes());
    const res = await server.call("kommo_move_lead_stage", {
      lead_id: F.OPEN_LEAD_ID,
      stage: "initial contact",
    });
    expect(writes(calls)).toEqual([]);
    expect(res.data.summary).toMatch(/already in Initial contact/);
  });

  it("refuses to move a closed lead", async () => {
    const { calls } = mockFetch(F.accountRoutes());
    const res = await server.call("kommo_move_lead_stage", {
      lead_id: F.WON_LEAD_ID,
      stage: "proposal",
    });
    expect(error(res).code).toBe("PRECONDITION");
    expect(writes(calls)).toEqual([]);
  });

  it("refuses a verified customer moving someone else's lead by id", async () => {
    const { calls } = mockFetch(F.accountRoutes());
    const res = await server.call(
      "kommo_move_lead_stage",
      { lead_id: F.BOB_LEAD_ID, stage: "proposal" },
      verified({ email: "ana@acme.com" }),
    );
    expect(error(res).code).toBe("PRECONDITION");
    expect(writes(calls)).toEqual([]);
  });

  it("refuses an unverified caller", async () => {
    const { calls } = mockFetch(F.accountRoutes());
    const res = await server.call(
      "kommo_move_lead_stage",
      { email: "ana@acme.com", stage: "proposal" },
      NOBODY,
    );
    expect(error(res).code).toBe("PRECONDITION");
    expect(writes(calls)).toEqual([]);
  });

  it("returns NOT_FOUND for an unknown lead id", async () => {
    mockFetch(F.accountRoutes());
    const res = await server.call("kommo_move_lead_stage", { lead_id: 4242, stage: "proposal" });
    expect(error(res).code).toBe("NOT_FOUND");
  });

  it("asks which lead when the customer has several open ones", async () => {
    const twoOpen = F.contact({
      _embedded: { leads: [{ id: F.OPEN_LEAD_ID }, { id: 102 }] },
    });
    const { calls } = mockFetch(
      F.accountRoutes({
        contacts: [twoOpen],
        leads: [F.lead(), F.lead({ id: 102, name: "Acme – add-on" })],
      }),
    );
    const res = await server.call("kommo_move_lead_stage", {
      email: "ana@acme.com",
      stage: "proposal",
    });
    expect(error(res).code).toBe("BAD_INPUT");
    expect(error(res).details.leads).toHaveLength(2);
    expect(writes(calls)).toEqual([]);

    const named = await server.call("kommo_move_lead_stage", {
      email: "ana@acme.com",
      lead: "add-on",
      stage: "proposal",
    });
    expect(named.data.summary).toMatch(/Acme – add-on/);
  });
});
