/**
 * pipedrive_create_lead against a stubbed Pipedrive: new visitor, returning
 * contact (linked, never changed or revealed), dedupe, and refusals.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch, verified, NOBODY } = require("./harness");
const { registerLeadTools } = require("../tools/leads");
const { resetCaches } = require("../lib/pipedrive");
const F = require("./fixtures");

let server;
beforeEach(() => {
  process.env.PIPEDRIVE_API_BASE = "https://acme.pipedrive.com";
  process.env.PIPEDRIVE_API_TOKEN = "api-tok";
  delete process.env.PIPEDRIVE_ACCESS_TOKEN;
  resetCaches();
  server = createFakeServer();
  registerLeadTools(server);
});

const error = (res) => JSON.parse(res.text);
const writes = (calls) => calls.filter((c) => c.method !== "GET");

const leadRoute = {
  method: "POST",
  path: "/api/v1/leads",
  reply: ({ body }) => ({ status: 201, body: F.ok(F.lead({ id: "new-lead", ...body })) }),
};
const noteRoute = {
  method: "POST",
  path: "/api/v1/notes",
  reply: ({ body }) => F.ok({ id: 9, ...body }),
};

describe("pipedrive_create_lead", () => {
  it("creates the organization, the contact, the lead and the note (staff)", async () => {
    const { calls } = mockFetch(
      F.accountRoutes([
        leadRoute,
        noteRoute,
        {
          method: "POST",
          path: "/api/v2/organizations",
          reply: ({ body }) => F.ok(F.organization({ id: 33, name: body.name })),
        },
        {
          method: "POST",
          path: "/api/v2/persons",
          reply: ({ body }) =>
            F.ok(
              F.person({
                id: 55,
                name: body.name,
                org_id: body.org_id,
                emails: body.emails,
                phones: [],
              }),
            ),
        },
      ]),
    );
    const res = await server.call("pipedrive_create_lead", {
      email: "Bo@New.io",
      name: "Bo Silva",
      company: "New Co",
      summary: "Wants a demo for 20 agents.\nBudget approved.",
      value: 5000,
      currency: "usd",
    });
    expect(res.isError).toBe(false);
    expect(writes(calls).map((c) => [c.path, c.body])).toEqual([
      ["/api/v2/organizations", { name: "New Co" }],
      [
        "/api/v2/persons",
        { name: "Bo Silva", emails: [{ value: "bo@new.io", primary: true }], org_id: 33 },
      ],
      [
        "/api/v1/leads",
        {
          title: "New Co – chat inquiry",
          person_id: 55,
          organization_id: 33,
          value: { amount: 5000, currency: "USD" },
        },
      ],
      [
        "/api/v1/notes",
        { content: "<p>Wants a demo for 20 agents.<br>Budget approved.</p>", lead_id: "new-lead" },
      ],
    ]);
    expect(res.data).toMatchObject({
      created: true,
      personCreated: true,
      person: { id: 55, name: "Bo Silva" },
    });
    expect(res.data.summary).toBe(
      'Created the lead "New Co – chat inquiry" with a new contact. The sales team will see it in Pipedrive Leads.',
    );
  });

  it("links an existing contact for an unverified visitor without changing or revealing it", async () => {
    const { calls } = mockFetch(F.accountRoutes([leadRoute, noteRoute]));
    const res = await server.call(
      "pipedrive_create_lead",
      { email: "ana@acme.com", name: "Not Ana", summary: "Pricing for 5 seats" },
      NOBODY,
    );
    expect(res.isError).toBe(false);
    expect(writes(calls).map((c) => c.path)).toEqual(["/api/v1/leads", "/api/v1/notes"]);
    expect(writes(calls)[0].body).toEqual({
      title: "Not Ana – chat inquiry",
      person_id: 1,
      organization_id: 10,
    });
    expect(writes(calls)[1].body.content).toMatch(/^<p>\[Unverified chat input/);
    expect(res.data).toEqual({
      leadId: "new-lead",
      title: "Not Ana – chat inquiry",
      summary:
        'Passed the request to the sales team as the lead "Not Ana – chat inquiry" in Pipedrive Leads.',
    });
    expect(res.text).not.toMatch(/Ana Lima|98765|Acme/);
  });

  it("never tells an unverified visitor that a lead already existed, nor its stored title", async () => {
    const { calls } = mockFetch(
      F.accountRoutes([
        leadRoute,
        noteRoute,
        {
          path: "/api/v1/leads",
          reply: () => F.ok([F.lead({ title: "ACME LTD – Chat Inquiry" })]),
        },
      ]),
    );
    const res = await server.call(
      "pipedrive_create_lead",
      { email: "ana@acme.com", title: "acme ltd – chat inquiry", summary: "probe" },
      NOBODY,
    );
    // The open lead was reused, but the answer is the one a new lead gets.
    expect(writes(calls).map((c) => c.path)).toEqual(["/api/v1/notes"]);
    expect(res.data).toEqual({
      leadId: F.LEAD_ID,
      title: "acme ltd – chat inquiry",
      summary:
        'Passed the request to the sales team as the lead "acme ltd – chat inquiry" in Pipedrive Leads.',
    });
    expect(res.text).not.toMatch(/ACME LTD|existing|created/);
  });

  it("shows the contact to the verified customer it belongs to", async () => {
    mockFetch(F.accountRoutes([leadRoute, noteRoute]));
    const res = await server.call(
      "pipedrive_create_lead",
      { email: "ana@acme.com", summary: "Upgrade question" },
      verified({ email: "ana@acme.com" }),
    );
    expect(res.data.person).toMatchObject({ id: 1, name: "Ana Lima" });
  });

  it("adds to the contact's open lead with the same title instead of duplicating it", async () => {
    const { calls } = mockFetch(
      F.accountRoutes([
        leadRoute,
        noteRoute,
        { path: "/api/v1/leads", reply: () => F.ok([F.lead()]) },
      ]),
    );
    const res = await server.call("pipedrive_create_lead", {
      phone: "+55 (11) 98765-4321",
      title: "acme ltd – CHAT inquiry",
      summary: "Follow-up question",
    });
    expect(writes(calls).map((c) => [c.path, c.body.lead_id])).toEqual([
      ["/api/v1/notes", F.LEAD_ID],
    ]);
    expect(res.data.created).toBe(false);
    expect(res.data.summary).toMatch(/^Added the request to the open lead/);
  });

  it("keeps the lead when only the note fails, and says so", async () => {
    mockFetch(
      F.accountRoutes([
        leadRoute,
        {
          method: "POST",
          path: "/api/v1/notes",
          reply: () => ({ status: 400, body: { success: false, error: "Bad note" } }),
        },
      ]),
    );
    const res = await server.call("pipedrive_create_lead", { email: "ana@acme.com", summary: "x" });
    expect(res.isError).toBe(false);
    expect(res.data.warning).toMatch(/pipedrive_add_note/);
  });

  it("needs an email or phone, a summary, and a currency with a value", async () => {
    const { calls } = mockFetch(F.accountRoutes([leadRoute]));
    expect(error(await server.call("pipedrive_create_lead", { summary: "x" }))).toMatchObject({
      code: "BAD_INPUT",
    });
    expect(
      error(await server.call("pipedrive_create_lead", { email: "a@b.co", summary: " " })),
    ).toMatchObject({
      details: { field: "summary" },
    });
    expect(
      error(
        await server.call("pipedrive_create_lead", { email: "a@b.co", summary: "x", value: 10 }),
      ),
    ).toMatchObject({ details: { field: "currency" } });
    expect(writes(calls)).toEqual([]);
  });

  it("maps a rate limit to RATE_LIMITED", async () => {
    mockFetch([
      {
        path: "/api/v2/persons/search",
        reply: () => ({
          status: 429,
          body: { success: false },
          headers: { "x-ratelimit-reset": "0.01" },
        }),
      },
    ]);
    const res = await server.call("pipedrive_create_lead", { email: "a@b.co", summary: "x" });
    expect(error(res)).toMatchObject({ code: "RATE_LIMITED", retryable: true });
  });
});
