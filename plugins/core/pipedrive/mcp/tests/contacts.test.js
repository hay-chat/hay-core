/**
 * pipedrive_get_contact and pipedrive_save_contact against a stubbed Pipedrive:
 * which requests they issue, what they return, and what they refuse.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch, verified, NOBODY } = require("./harness");
const { registerContactTools } = require("../tools/contacts");
const { resetCaches } = require("../lib/pipedrive");
const F = require("./fixtures");

let server;
beforeEach(() => {
  process.env.PIPEDRIVE_API_BASE = "https://acme.pipedrive.com";
  process.env.PIPEDRIVE_ACCESS_TOKEN = "tok";
  resetCaches();
  server = createFakeServer();
  registerContactTools(server);
});

const error = (res) => JSON.parse(res.text);
const writes = (calls) => calls.filter((c) => c.method !== "GET");

describe("pipedrive_get_contact", () => {
  it("returns the person, organization, deals, leads and next activities for staff", async () => {
    const { calls } = mockFetch(F.accountRoutes());
    const res = await server.call("pipedrive_get_contact", { email: " Ana@Acme.com " });

    expect(res.isError).toBe(false);
    const search = calls.find((c) => c.path === "/api/v2/persons/search");
    expect(Object.fromEntries(search.query)).toMatchObject({
      term: "ana@acme.com",
      fields: "email",
      exact_match: "true",
    });
    expect(calls.find((c) => c.path === "/api/v2/deals").query.get("status")).toBe("open,won,lost");
    expect(res.data.person).toEqual({
      id: 1,
      name: "Ana Lima",
      emails: ["ana@acme.com"],
      phones: ["+55 11 98765-4321"],
      organizationId: 10,
      ownerId: 7,
    });
    expect(res.data.organization).toEqual({
      id: 10,
      name: "Acme Ltd",
      address: "Rua Augusta 100, São Paulo",
      website: "https://acme.example",
    });
    expect(res.data.deals).toEqual([
      expect.objectContaining({
        title: "Acme – annual plan",
        stage: "Qualified",
        pipeline: "Sales",
        value: "1200 EUR",
      }),
    ]);
    expect(res.data.upcomingActivities[0]).toMatchObject({
      subject: "Send proposal",
      dueTimeUtc: "15:00",
    });
    expect(res.data.recentNotes).toBeUndefined();
    expect(res.data.summary).toBe(
      "Ana Lima (Acme Ltd) — 1 open deal: Acme – annual plan (Qualified, 1200 EUR) — next activity: Send proposal on 2026-12-09.",
    );
    expect(writes(calls)).toEqual([]);
  });

  it("includes recent notes as plain text only when asked", async () => {
    mockFetch(F.accountRoutes());
    const res = await server.call("pipedrive_get_contact", {
      email: "ana@acme.com",
      include_notes: true,
    });
    expect(res.data.recentNotes).toEqual([
      { addedAt: "2026-12-01 09:00:00", dealId: 100, text: "Wants 20 seats & SSO" },
    ]);
  });

  it("ignores include_notes for the verified customer: internal notes are staff only", async () => {
    const { calls } = mockFetch(F.accountRoutes());
    const res = await server.call(
      "pipedrive_get_contact",
      { email: "ana@acme.com", include_notes: true },
      verified({ email: "ana@acme.com" }),
    );
    expect(res.isError).toBe(false);
    expect(res.data).not.toHaveProperty("recentNotes");
    expect(res.text).not.toMatch(/Wants 20 seats/);
    expect(calls.some((c) => c.path === "/api/v1/notes")).toBe(false);
  });

  it("finds a verified customer by their own phone however it is formatted", async () => {
    const { calls } = mockFetch(F.accountRoutes());
    const res = await server.call(
      "pipedrive_get_contact",
      { phone: "(11) 98765 4321" },
      verified({ phone: "+5511987654321" }),
    );
    expect(res.isError).toBe(false);
    expect(res.data.person.id).toBe(1);
    expect(calls[0].query.get("fields")).toBe("phone");
  });

  it("refuses a verified customer asking for someone else's contact, before any request", async () => {
    const { calls } = mockFetch(F.accountRoutes());
    const res = await server.call(
      "pipedrive_get_contact",
      { email: "boss@acme.com" },
      verified({ email: "ana@acme.com" }),
    );
    expect(res.isError).toBe(true);
    expect(error(res).code).toBe("PRECONDITION");
    expect(calls).toEqual([]);
  });

  it("refuses an unverified caller and ignores a person id from a customer", async () => {
    const { calls } = mockFetch(F.accountRoutes());
    const res = await server.call("pipedrive_get_contact", { email: "ana@acme.com" }, NOBODY);
    expect(error(res).code).toBe("PRECONDITION");
    expect(error(res).message).toMatch(/pipedrive_create_lead/);
    expect(calls).toEqual([]);

    const byId = await server.call(
      "pipedrive_get_contact",
      { person_id: 1 },
      verified({ email: "someone@else.com" }),
    );
    expect(error(byId).code).toBe("NOT_FOUND");
  });

  it("says how to add a contact nobody has", async () => {
    mockFetch(F.accountRoutes());
    const res = await server.call("pipedrive_get_contact", { email: "new@visitor.com" });
    expect(error(res).code).toBe("NOT_FOUND");
    expect(error(res).message).toMatch(/pipedrive_save_contact/);
  });

  it("asks for an email or phone when staff give nothing", async () => {
    mockFetch(F.accountRoutes());
    const res = await server.call("pipedrive_get_contact", {});
    expect(error(res)).toMatchObject({ code: "BAD_INPUT" });
  });

  it("lists duplicates sharing the email", async () => {
    mockFetch(
      F.accountRoutes([
        {
          path: "/api/v2/persons/search",
          reply: () => F.searchResult([F.searchItem(), F.searchItem({ id: 2, name: "Ana L." })]),
        },
      ]),
    );
    const res = await server.call("pipedrive_get_contact", { email: "ana@acme.com" });
    expect(res.data.otherMatches).toEqual([{ id: 2, name: "Ana L.", organization: "Acme Ltd" }]);
  });

  it("passes an expired token on as AUTH_FAILED", async () => {
    mockFetch([
      {
        path: "/api/v2/persons/search",
        reply: () => ({ status: 401, body: { success: false, error: "unauthorized access" } }),
      },
    ]);
    const res = await server.call("pipedrive_get_contact", { email: "ana@acme.com" });
    expect(error(res)).toMatchObject({ code: "AUTH_FAILED", retryable: false });
  });
});

describe("pipedrive_save_contact", () => {
  it("creates a new person with their organization", async () => {
    const { calls } = mockFetch(
      F.accountRoutes([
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
                phones: body.phones,
              }),
            ),
        },
      ]),
    );
    const res = await server.call(
      "pipedrive_save_contact",
      { email: "bo@new.io", phone: "+351 912 345 678", name: "Bo Silva", company: "New Co" },
      NOBODY,
    );
    expect(res.isError).toBe(false);
    expect(writes(calls).map((c) => [c.path, c.body])).toEqual([
      ["/api/v2/organizations", { name: "New Co" }],
      [
        "/api/v2/persons",
        {
          name: "Bo Silva",
          emails: [{ value: "bo@new.io", primary: true }],
          phones: [{ value: "+351 912 345 678", primary: true }],
          org_id: 33,
        },
      ],
    ]);
    // An unverified caller learns nothing back, not even that the contact was new.
    expect(res.data).toEqual({
      saved: true,
      summary: "Passed the contact details to the team in Pipedrive.",
    });
  });

  it("tells staff what was created", async () => {
    mockFetch(
      F.accountRoutes([
        {
          method: "POST",
          path: "/api/v2/persons",
          reply: ({ body }) => F.ok(F.person({ id: 55, name: body.name, emails: body.emails })),
        },
      ]),
    );
    const res = await server.call("pipedrive_save_contact", { email: "bo@new.io", name: "Bo" });
    expect(res.data).toMatchObject({ created: true, person: { id: 55, name: "Bo" } });
    expect(res.data.summary).toBe("Added Bo to Pipedrive.");
  });

  it("asks for the name before creating a contact", async () => {
    const { calls } = mockFetch(F.accountRoutes());
    const res = await server.call("pipedrive_save_contact", { email: "bo@new.io" });
    expect(error(res)).toMatchObject({ code: "BAD_INPUT", details: { field: "name" } });
    expect(writes(calls)).toEqual([]);
  });

  it("adds a phone to the verified customer's contact and keeps the existing ones", async () => {
    const { calls } = mockFetch(
      F.accountRoutes([
        {
          method: "PATCH",
          path: "/api/v2/persons/1",
          reply: ({ body }) => F.ok(F.person({ phones: body.phones })),
        },
      ]),
    );
    const res = await server.call(
      "pipedrive_save_contact",
      { email: "ana@acme.com", new_phone: "+55 21 99999-0000" },
      verified({ email: "ana@acme.com" }),
    );
    expect(res.isError).toBe(false);
    expect(writes(calls)).toHaveLength(1);
    expect(writes(calls)[0].body).toEqual({
      phones: [
        { value: "+55 11 98765-4321", primary: true, label: "mobile" },
        { value: "+55 21 99999-0000", primary: false },
      ],
    });
    expect(res.data.summary).toBe("Updated Ana Lima's phone in Pipedrive.");
  });

  it("changes nothing when the details are already there", async () => {
    const { calls } = mockFetch(F.accountRoutes());
    const res = await server.call("pipedrive_save_contact", {
      email: "ana@acme.com",
      name: "ana lima",
      new_phone: "11 98765-4321",
    });
    expect(res.data.updated).toBe(false);
    expect(writes(calls)).toEqual([]);
  });

  it("never changes an existing contact for an unverified caller: a labelled note instead", async () => {
    const { calls } = mockFetch(
      F.accountRoutes([
        { method: "POST", path: "/api/v1/notes", reply: ({ body }) => F.ok({ id: 9, ...body }) },
      ]),
    );
    const res = await server.call(
      "pipedrive_save_contact",
      { email: "ana@acme.com", name: "Someone Else", new_email: "attacker@evil.io" },
      NOBODY,
    );
    expect(res.isError).toBe(false);
    expect(writes(calls).map((c) => c.path)).toEqual(["/api/v1/notes"]);
    expect(writes(calls)[0].body.person_id).toBe(1);
    expect(writes(calls)[0].body.content).toMatch(/^<p>\[Unverified chat input/);
    expect(writes(calls)[0].body.content).toMatch(/New email: attacker@evil.io/);
    expect(res.text).not.toMatch(/Ana|98765/);
  });

  it("gives an unverified caller the same answer whether the contact exists or not", async () => {
    const existing = F.accountRoutes([
      { method: "POST", path: "/api/v1/notes", reply: ({ body }) => F.ok({ id: 9, ...body }) },
    ]);
    mockFetch(existing);
    const known = await server.call(
      "pipedrive_save_contact",
      { email: "ana@acme.com", name: "Ana" },
      NOBODY,
    );
    mockFetch(
      F.accountRoutes([
        { path: "/api/v2/persons/search", reply: () => F.searchResult([]) },
        {
          method: "POST",
          path: "/api/v2/persons",
          reply: ({ body }) => F.ok(F.person({ id: 56, name: body.name })),
        },
      ]),
    );
    const unknown = await server.call(
      "pipedrive_save_contact",
      { email: "nobody@new.io", name: "Ana" },
      NOBODY,
    );
    expect(known.text).toBe(unknown.text);
  });

  it("asks an unverified caller for the name before looking anyone up", async () => {
    const { calls } = mockFetch(F.accountRoutes());
    const res = await server.call("pipedrive_save_contact", { email: "ana@acme.com" }, NOBODY);
    expect(error(res)).toMatchObject({ code: "BAD_INPUT", details: { field: "name" } });
    expect(calls).toEqual([]);
  });

  it("rejects a malformed email without calling Pipedrive", async () => {
    const { calls } = mockFetch(F.accountRoutes());
    const res = await server.call("pipedrive_save_contact", { email: "ana at acme" });
    expect(error(res)).toMatchObject({ code: "BAD_INPUT", details: { field: "email" } });
    expect(calls).toEqual([]);
  });

  it("reports a failed save as OUTCOME_UNKNOWN", async () => {
    mockFetch(
      F.accountRoutes([
        {
          method: "POST",
          path: "/api/v2/persons",
          reply: () => ({ status: 503, body: { success: false } }),
        },
      ]),
    );
    const res = await server.call("pipedrive_save_contact", { email: "bo@new.io", name: "Bo" });
    expect(error(res).code).toBe("OUTCOME_UNKNOWN");
  });
});
