/**
 * attio_add_to_list (lead capture) against a stubbed Attio.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch, verified, NOBODY } = require("./harness");
const { registerListTools } = require("../tools/lists");
const { resetCaches } = require("../lib/attio");
const F = require("./fixtures");

let server;
beforeEach(() => {
  process.env.ATTIO_ACCESS_TOKEN = "tok";
  delete process.env.ATTIO_LEAD_LIST;
  resetCaches();
  server = createFakeServer();
  registerListTools(server);
});

const error = (res) => JSON.parse(res.text);
const writes = (calls) => calls.filter((c) => c.method !== "GET" && !c.path.endsWith("/query"));
const entryRoute = (list = F.LIST_ID) => ({
  method: "PUT",
  path: `/v2/lists/${list}/entries`,
  reply: () => F.ok({ id: { entry_id: "e-new" } }),
});
const noteRoute = {
  method: "POST",
  path: "/v2/notes",
  reply: () => F.ok({ id: { note_id: "n1" } }),
};
const newPersonRoute = {
  method: "PUT",
  path: "/v2/objects/people/records",
  reply: () =>
    F.ok(
      F.person({
        id: "p-new",
        name: "Bo Silva",
        emails: ["bo@new.io"],
        phones: [],
        companyId: null,
      }),
    ),
};

describe("attio_add_to_list", () => {
  it("creates a new visitor and adds them to the default lead list at a stage, with a note", async () => {
    process.env.ATTIO_LEAD_LIST = "inbound leads";
    const { calls } = mockFetch(
      F.routes([entryRoute(), noteRoute, newPersonRoute], { people: [] }),
    );
    const res = await server.call(
      "attio_add_to_list",
      { email: "bo@new.io", name: "Bo Silva", stage: "new", summary: "Wants a demo for 20 seats." },
      NOBODY,
    );
    expect(res.isError).toBe(false);
    const w = writes(calls);
    expect(w.map((c) => [c.method, c.path])).toEqual([
      ["PUT", "/v2/objects/people/records"],
      ["PUT", `/v2/lists/${F.LIST_ID}/entries`],
      ["POST", "/v2/notes"],
    ]);
    expect(w[1].body).toEqual({
      data: {
        parent_record_id: "p-new",
        parent_object: "people",
        entry_values: { lead_stage: "New" },
      },
    });
    expect(w[2].body.data).toMatchObject({
      parent_object: "people",
      parent_record_id: "p-new",
      title: "Chat lead: Inbound leads",
    });
    expect(w[2].body.data.content).toMatch(
      /^\[Unverified chat input.*\n\nWants a demo for 20 seats\.$/s,
    );
    expect(res.data).toEqual({
      list: "Inbound leads",
      summary: 'Passed the request to the team on "Inbound leads" in Attio.',
    });
  });

  it("gives an unverified visitor the same answer whether or not the person exists", async () => {
    const answers = [];
    for (const people of [[], [F.person()]]) {
      mockFetch(F.routes([entryRoute(), noteRoute, newPersonRoute], { people }));
      const res = await server.call(
        "attio_add_to_list",
        { email: "ana@acme.com", list: "Inbound leads", summary: "Pricing?" },
        NOBODY,
      );
      answers.push(res.text);
    }
    expect(answers[0]).toBe(answers[1]);
  });

  it("adds a verified customer's own new entry and shows them their record", async () => {
    const { calls } = mockFetch(F.routes([entryRoute(), noteRoute]));
    const res = await server.call(
      "attio_add_to_list",
      { email: "ana@acme.com", list: "Inbound leads", summary: "Pricing?" },
      verified({ email: "ana@acme.com" }),
    );
    expect(res.data).toMatchObject({ added: true, person: { id: F.PERSON_ID } });
    expect(writes(calls).find((c) => c.path === "/v2/notes").body.data.content).toBe("Pricing?");
  });

  it("links an existing person for a visitor without changing their entry or revealing them", async () => {
    const { calls } = mockFetch(
      F.routes([entryRoute(), noteRoute], {
        entries: [{ list_id: F.LIST_ID, list_api_slug: "inbound_leads", entry_id: "e1" }],
      }),
    );
    const res = await server.call(
      "attio_add_to_list",
      {
        email: "ana@acme.com",
        list: "Inbound leads",
        stage: "Qualified",
        summary: "Asked for pricing.",
      },
      NOBODY,
    );
    expect(res.isError).toBe(false);
    expect(writes(calls).map((c) => c.path)).toEqual(["/v2/notes"]);
    expect(res.text).not.toMatch(/Ana|already|p-ana/);
    expect(res.data.summary).toBe('Passed the request to the team on "Inbound leads" in Attio.');
  });

  it("does not let a verified customer move their existing entry to another stage", async () => {
    const { calls } = mockFetch(
      F.routes([entryRoute(), noteRoute], {
        entries: [{ list_id: F.LIST_ID, list_api_slug: "inbound_leads", entry_id: "e1" }],
      }),
    );
    const res = await server.call(
      "attio_add_to_list",
      { email: "ana@acme.com", list: "inbound_leads", stage: "qualified", summary: "Buy now." },
      verified({ email: "ana@acme.com" }),
    );
    expect(writes(calls).map((c) => c.path)).toEqual(["/v2/notes"]);
    expect(res.data.summary).toBe(
      'Ana Lima was already on "Inbound leads"; added the request as a note.',
    );
  });

  it("moves an existing entry to the stage staff ask for", async () => {
    const { calls } = mockFetch(
      F.routes([entryRoute(), noteRoute], {
        entries: [{ list_id: F.LIST_ID, list_api_slug: "inbound_leads", entry_id: "e1" }],
      }),
    );
    const res = await server.call("attio_add_to_list", {
      email: "ana@acme.com",
      list: "inbound_leads",
      stage: "contacted",
      summary: "Booked a call.",
    });
    expect(writes(calls).map((c) => c.path)).toEqual([
      `/v2/lists/${F.LIST_ID}/entries`,
      "/v2/notes",
    ]);
    expect(res.data.summary).toBe(
      'Ana Lima was already on "Inbound leads"; moved to Contacted; added the request as a note.',
    );
  });

  it("adds the person's company to a list of companies", async () => {
    const { calls } = mockFetch(F.routes([entryRoute(F.COMPANY_LIST_ID), noteRoute]));
    const res = await server.call("attio_add_to_list", {
      email: "ana@acme.com",
      list: "Target accounts",
      summary: "Enterprise interest.",
    });
    expect(res.isError).toBe(false);
    expect(writes(calls)[0].body.data).toEqual({
      parent_record_id: F.COMPANY_ID,
      parent_object: "companies",
      entry_values: {},
    });
  });

  it("asks for the company website for a list of companies before creating anyone", async () => {
    const { calls } = mockFetch(
      F.routes([entryRoute(F.COMPANY_LIST_ID), noteRoute, newPersonRoute], { people: [] }),
    );
    const res = await server.call(
      "attio_add_to_list",
      { email: "bo@gmail.com", list: "Target accounts", summary: "x" },
      NOBODY,
    );
    expect(error(res)).toMatchObject({ code: "BAD_INPUT", details: { field: "company_domain" } });
    expect(writes(calls)).toEqual([]);
  });

  it("asks which list when none is configured, naming the lists", async () => {
    const { calls } = mockFetch(F.routes());
    const res = await server.call(
      "attio_add_to_list",
      { email: "bo@new.io", summary: "x" },
      NOBODY,
    );
    expect(error(res).code).toBe("BAD_INPUT");
    expect(error(res).message).toMatch(/Inbound leads, Target accounts/);
    expect(writes(calls)).toEqual([]);
  });

  it("refuses a stage on a list without stages, and an unknown stage", async () => {
    const { calls } = mockFetch(F.routes());
    const noStages = await server.call("attio_add_to_list", {
      email: "bo@new.io",
      list: "Target accounts",
      stage: "New",
      summary: "x",
    });
    expect(error(noStages).message).toMatch(/has no stages/);
    const unknown = await server.call("attio_add_to_list", {
      email: "bo@new.io",
      list: "Inbound leads",
      stage: "Won",
      summary: "x",
    });
    expect(error(unknown).message).toMatch(/New, Contacted, Qualified/);
    expect(writes(calls)).toEqual([]);
  });

  it("keeps the entry when the note fails, and says so", async () => {
    mockFetch(
      F.routes([
        entryRoute(),
        {
          method: "POST",
          path: "/v2/notes",
          reply: () => ({ status: 400, body: { status_code: 400, message: "Bad note" } }),
        },
      ]),
    );
    const res = await server.call("attio_add_to_list", {
      email: "ana@acme.com",
      list: "Inbound leads",
      summary: "x",
    });
    expect(res.isError).toBe(false);
    expect(res.data.warning).toMatch(/attio_add_note/);
  });

  it("needs an email or phone and a summary", async () => {
    const { calls } = mockFetch(F.routes());
    expect(
      error(await server.call("attio_add_to_list", { list: "Inbound leads", summary: "x" }, NOBODY))
        .code,
    ).toBe("BAD_INPUT");
    expect(
      error(await server.call("attio_add_to_list", { email: "bo@new.io", summary: " " }, NOBODY))
        .details.field,
    ).toBe("summary");
    expect(writes(calls)).toEqual([]);
  });
});
