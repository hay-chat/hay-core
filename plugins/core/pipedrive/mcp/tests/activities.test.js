/**
 * pipedrive_add_note and pipedrive_schedule_follow_up against a stubbed Pipedrive.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch, verified, NOBODY } = require("./harness");
const { registerActivityTools } = require("../tools/activities");
const { resetCaches } = require("../lib/pipedrive");
const F = require("./fixtures");

let server;
beforeEach(() => {
  process.env.PIPEDRIVE_API_BASE = "https://acme.pipedrive.com";
  process.env.PIPEDRIVE_ACCESS_TOKEN = "tok";
  resetCaches();
  server = createFakeServer();
  registerActivityTools(server);
});
afterEach(() => vi.useRealTimers());

const error = (res) => JSON.parse(res.text);
const writes = (calls) => calls.filter((c) => c.method !== "GET");

const noteRoute = {
  method: "POST",
  path: "/api/v1/notes",
  reply: ({ body }) => F.ok({ id: 9, ...body }),
};
const activityRoute = {
  method: "POST",
  path: "/api/v2/activities",
  reply: ({ body }) => F.ok({ id: 42, ...body }),
};

describe("pipedrive_add_note", () => {
  it("adds an escaped note to the verified customer's contact and deal", async () => {
    const { calls } = mockFetch(F.accountRoutes([noteRoute]));
    const res = await server.call(
      "pipedrive_add_note",
      { email: "ana@acme.com", deal: "annual", content: "Asked for <script> & invoices" },
      verified({ email: "ana@acme.com" }),
    );
    expect(res.isError).toBe(false);
    expect(writes(calls)[0].body).toEqual({
      content: "<p>Asked for &lt;script&gt; &amp; invoices</p>",
      person_id: 1,
      deal_id: 100,
    });
    expect(res.data.summary).toBe(
      'Added the note to Ana Lima and the deal "Acme – annual plan" in Pipedrive.',
    );
  });

  it("lets an unverified visitor add a note without learning anything about the contact", async () => {
    const { calls } = mockFetch(F.accountRoutes([noteRoute]));
    const res = await server.call(
      "pipedrive_add_note",
      { email: "ana@acme.com", content: "New phone: +351 900 000 000" },
      NOBODY,
    );
    expect(writes(calls)[0].body).toEqual({
      content:
        "<p>[Unverified chat input: written in a chat whose sender was not verified as this " +
        "contact. Check before acting on it.]</p><p>New phone: +351 900 000 000</p>",
      person_id: 1,
    });
    expect(res.data.summary).toBe("Added the note to the customer's contact in Pipedrive.");
    expect(res.text).not.toMatch(/Ana Lima|personId/);
  });

  it("gives an unverified visitor the same answer whether or not the contact exists", async () => {
    const created = {
      method: "POST",
      path: "/api/v2/persons",
      reply: ({ body }) => F.ok(F.person({ id: 77, name: body.name, emails: body.emails })),
    };
    mockFetch(F.accountRoutes([noteRoute, created]));
    const known = await server.call(
      "pipedrive_add_note",
      { email: "ana@acme.com", content: "Call me" },
      NOBODY,
    );
    const { calls } = mockFetch(F.accountRoutes([noteRoute, created]));
    const unknown = await server.call(
      "pipedrive_add_note",
      { email: "nobody@new.io", content: "Call me" },
      NOBODY,
    );
    expect(unknown.isError).toBe(false);
    expect(unknown.text).toBe(known.text);
    expect(writes(calls).map((c) => c.path)).toEqual(["/api/v2/persons", "/api/v1/notes"]);
    expect(writes(calls)[0].body).toEqual({
      name: "nobody@new.io",
      emails: [{ value: "nobody@new.io", primary: true }],
    });
    expect(writes(calls)[1].body.person_id).toBe(77);
  });

  it("does not label the verified customer's own note", async () => {
    const { calls } = mockFetch(F.accountRoutes([noteRoute]));
    await server.call(
      "pipedrive_add_note",
      { email: "ana@acme.com", content: "Prefers email" },
      verified({ email: "ana@acme.com" }),
    );
    expect(writes(calls)[0].body.content).toBe("<p>Prefers email</p>");
  });

  it("does not let an unverified visitor name the contact's deals", async () => {
    const { calls } = mockFetch(F.accountRoutes([noteRoute]));
    const res = await server.call(
      "pipedrive_add_note",
      { email: "ana@acme.com", deal_id: 100, content: "x" },
      NOBODY,
    );
    expect(error(res).code).toBe("PRECONDITION");
    expect(writes(calls)).toEqual([]);
  });

  it("refuses a deal or lead that belongs to another contact", async () => {
    const { calls } = mockFetch(
      F.accountRoutes([
        noteRoute,
        { path: `/api/v2/deals/${F.DEAL_ID}`, reply: () => F.ok(F.deal({ person_id: 99 })) },
        { path: `/api/v1/leads/${F.LEAD_ID}`, reply: () => F.ok(F.lead({ person_id: 99 })) },
      ]),
    );
    const byDeal = await server.call("pipedrive_add_note", {
      email: "ana@acme.com",
      deal_id: 100,
      content: "x",
    });
    expect(error(byDeal).code).toBe("PRECONDITION");
    const byLead = await server.call("pipedrive_add_note", {
      email: "ana@acme.com",
      lead_id: F.LEAD_ID,
      content: "x",
    });
    expect(error(byLead).code).toBe("PRECONDITION");
    expect(writes(calls)).toEqual([]);
  });

  it("attaches the note to the lead created earlier in the chat", async () => {
    const { calls } = mockFetch(F.accountRoutes([noteRoute]));
    await server.call(
      "pipedrive_add_note",
      { email: "ana@acme.com", lead_id: F.LEAD_ID, content: "More detail" },
      NOBODY,
    );
    expect(writes(calls)[0].body).toMatchObject({ person_id: 1, lead_id: F.LEAD_ID });
  });

  it("says how to create a contact nobody has", async () => {
    const { calls } = mockFetch(F.accountRoutes([noteRoute]));
    const res = await server.call("pipedrive_add_note", { email: "new@visitor.io", content: "x" });
    expect(error(res).code).toBe("NOT_FOUND");
    expect(error(res).message).toMatch(/pipedrive_create_lead/);
    expect(writes(calls)).toEqual([]);
  });
});

describe("pipedrive_schedule_follow_up", () => {
  it("schedules a call for tomorrow at a local time, converted to UTC, for the deal owner", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-07T12:00:00Z"));
    const { calls } = mockFetch(F.accountRoutes([activityRoute]));
    const res = await server.call(
      "pipedrive_schedule_follow_up",
      {
        email: "ana@acme.com",
        deal_id: 100,
        subject: "Call Ana about the annual plan",
        type: "ligação",
        due_date: "amanhã",
        due_time: "3pm",
        time_zone: "America/Sao_Paulo",
        note: "She prefers mornings",
      },
      verified({ email: "ana@acme.com" }),
    );
    expect(res.isError).toBe(false);
    expect(writes(calls)[0].body).toEqual({
      subject: "Call Ana about the annual plan",
      type: "call",
      due_date: "2026-12-08",
      due_time: "18:00",
      owner_id: 7,
      deal_id: 100,
      org_id: 10,
      participants: [{ person_id: 1, primary: true }],
      note: "<p>She prefers mornings</p>",
    });
    expect(res.data.summary).toBe(
      'Scheduled call "Call Ana about the annual plan" for 2026-12-08 18:00 UTC on Ana Lima (deal "Acme – annual plan"), assigned to the account owner.',
    );
    expect(res.data.readAs).toBe("2026-12-08 15:00 America/Sao_Paulo");
  });

  it("defaults to an untimed call tomorrow", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-07T12:00:00Z"));
    const { calls } = mockFetch(F.accountRoutes([activityRoute]));
    await server.call("pipedrive_schedule_follow_up", {
      email: "ana@acme.com",
      subject: "Check in",
    });
    const body = writes(calls)[0].body;
    expect(body).toMatchObject({ type: "call", due_date: "2026-12-08", owner_id: 7 });
    expect(body.due_time).toBeUndefined();
  });

  it("labels an unverified visitor's follow-up as unverified chat input", async () => {
    const { calls } = mockFetch(F.accountRoutes([activityRoute]));
    const res = await server.call(
      "pipedrive_schedule_follow_up",
      { email: "ana@acme.com", subject: "Refund me now" },
      NOBODY,
    );
    expect(res.isError).toBe(false);
    expect(writes(calls)[0].body.note).toMatch(
      /^<p>\[Unverified chat input.*<\/p><p>Refund me now<\/p>$/,
    );
    expect(res.text).not.toMatch(/Ana Lima/);
  });

  it("names the account's activity types when the type is unknown", async () => {
    const { calls } = mockFetch(F.accountRoutes([activityRoute]));
    const res = await server.call("pipedrive_schedule_follow_up", {
      email: "ana@acme.com",
      subject: "x",
      type: "carrier pigeon",
    });
    expect(error(res).code).toBe("BAD_INPUT");
    expect(error(res).message).toMatch(/Call, Meeting, Task, Email/);
    expect(writes(calls)).toEqual([]);
  });

  it("rejects an unreadable date before calling Pipedrive", async () => {
    const { calls } = mockFetch(F.accountRoutes([activityRoute]));
    const res = await server.call("pipedrive_schedule_follow_up", {
      email: "ana@acme.com",
      subject: "x",
      due_date: "next blue moon",
    });
    expect(error(res)).toMatchObject({ code: "BAD_INPUT", details: { field: "due_date" } });
    expect(calls).toEqual([]);
  });

  it("passes a missing scope on as SCOPE_MISSING", async () => {
    mockFetch(
      F.accountRoutes([
        {
          method: "POST",
          path: "/api/v2/activities",
          reply: () => ({ status: 403, body: { success: false, error: "Scope and URL mismatch" } }),
        },
      ]),
    );
    const res = await server.call("pipedrive_schedule_follow_up", {
      email: "ana@acme.com",
      subject: "x",
    });
    expect(error(res)).toMatchObject({ code: "SCOPE_MISSING" });
  });
});
