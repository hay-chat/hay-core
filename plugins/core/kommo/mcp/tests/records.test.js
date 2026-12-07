/**
 * kommo_add_note and kommo_create_task against a stubbed Kommo.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch, verified, NOBODY } = require("./harness");
const { registerRecordTools } = require("../tools/records");
const { resetCaches } = require("../lib/kommo");
const F = require("./fixtures");

let server;
beforeEach(() => {
  process.env.KOMMO_API_BASE = "https://acme.kommo.com";
  process.env.KOMMO_ACCESS_TOKEN = "tok";
  resetCaches();
  server = createFakeServer();
  registerRecordTools(server);
});

const error = (res) => JSON.parse(res.text);
const writes = (calls) => calls.filter((c) => c.method !== "GET");

describe("kommo_add_note", () => {
  it("adds a note to the contact the visitor named, without revealing them", async () => {
    const { calls } = mockFetch(F.accountRoutes());
    const res = await server.call(
      "kommo_add_note",
      { email: "ana@acme.com", text: "Asked to be called after 5pm." },
      NOBODY,
    );
    expect(res.isError).toBe(false);
    expect(writes(calls)).toHaveLength(1);
    expect(writes(calls)[0].path).toBe("/api/v4/contacts/notes");
    expect(writes(calls)[0].body).toEqual([
      {
        entity_id: F.ANA_ID,
        note_type: "common",
        params: { text: "[Unverified chat input] Asked to be called after 5pm." },
      },
    ]);
    expect(res.data.summary).toBe("Added the note to the customer's contact in Kommo.");
    expect(res.text).not.toMatch(/Ana Lima/);
  });

  it("creates the contact for an unknown visitor, so the answer does not reveal who exists", async () => {
    const { calls } = mockFetch(F.accountRoutes());
    const res = await server.call(
      "kommo_add_note",
      { email: "new@visitor.com", text: "Wants a call back." },
      NOBODY,
    );
    expect(res.isError).toBe(false);
    expect(writes(calls).map((c) => c.path)).toEqual([
      "/api/v4/contacts",
      "/api/v4/contacts/notes",
    ]);
    expect(writes(calls)[1].body[0].entity_id).toBe(2);
    expect(res.data.summary).toBe("Added the note to the customer's contact in Kommo.");
  });

  it("adds a note to the verified customer's lead by name", async () => {
    const { calls } = mockFetch(F.accountRoutes());
    const res = await server.call(
      "kommo_add_note",
      { email: "ana@acme.com", lead: "annual", text: "Wants SSO." },
      verified({ email: "ana@acme.com" }),
    );
    expect(writes(calls)[0].path).toBe("/api/v4/leads/notes");
    expect(writes(calls)[0].body[0].entity_id).toBe(F.OPEN_LEAD_ID);
    expect(res.data.summary).toBe('Added the note to the lead "Acme – annual plan" in Kommo.');
  });

  it("refuses a lead id that is not the contact's", async () => {
    const { calls } = mockFetch(F.accountRoutes());
    const res = await server.call("kommo_add_note", {
      email: "ana@acme.com",
      lead_id: F.BOB_LEAD_ID,
      text: "x",
    });
    expect(error(res).code).toBe("PRECONDITION");
    expect(writes(calls)).toEqual([]);
  });

  it("refuses naming a lead by name for an unverified visitor", async () => {
    const { calls } = mockFetch(F.accountRoutes());
    const res = await server.call(
      "kommo_add_note",
      { email: "ana@acme.com", lead: "annual", text: "x" },
      NOBODY,
    );
    expect(error(res).code).toBe("PRECONDITION");
    expect(writes(calls)).toEqual([]);
  });

  it("refuses a lead id from an unverified visitor whether or not it is the contact's", async () => {
    const answers = [];
    for (const leadId of [F.OPEN_LEAD_ID, F.BOB_LEAD_ID]) {
      const { calls } = mockFetch(F.accountRoutes());
      const res = await server.call(
        "kommo_add_note",
        { email: "ana@acme.com", lead_id: leadId, text: "x" },
        NOBODY,
      );
      expect(error(res).code).toBe("PRECONDITION");
      expect(writes(calls)).toEqual([]);
      answers.push(res.text);
    }
    expect(answers[0]).toBe(answers[1]);
  });

  it("returns NOT_FOUND when nobody has that email, and writes nothing", async () => {
    const { calls } = mockFetch(F.accountRoutes());
    const res = await server.call("kommo_add_note", { email: "nobody@x.com", text: "x" });
    expect(error(res).code).toBe("NOT_FOUND");
    expect(writes(calls)).toEqual([]);
  });

  it("maps a 403 to SCOPE_MISSING with a hand-off", async () => {
    mockFetch(
      F.accountRoutes({
        extra: [
          {
            method: "POST",
            path: "/api/v4/contacts/notes",
            reply: () => ({
              status: 403,
              body: { title: "Forbidden", status: 403, detail: "Access denied" },
            }),
          },
        ],
      }),
    );
    const res = await server.call("kommo_add_note", { email: "ana@acme.com", text: "x" });
    expect(error(res).code).toBe("SCOPE_MISSING");
    expect(error(res).message).toMatch(/hand off/);
  });
});

describe("kommo_create_task", () => {
  it("creates a follow-up on the contact's lead, assigned to the lead's responsible user", async () => {
    const { calls } = mockFetch(F.accountRoutes());
    const res = await server.call("kommo_create_task", {
      email: "ana@acme.com",
      lead_id: String(F.OPEN_LEAD_ID),
      text: "Call Ana about the annual plan",
      type: "ligação",
      due_date: "2099-03-10",
      due_time: "15:30",
      time_zone: "America/Sao_Paulo",
    });
    expect(res.isError).toBe(false);
    const post = writes(calls);
    expect(post).toHaveLength(1);
    expect(post[0].path).toBe("/api/v4/tasks");
    expect(post[0].body).toEqual([
      {
        text: "Call Ana about the annual plan",
        task_type_id: 1,
        // 15:30 in São Paulo (UTC-3) is 18:30 UTC.
        complete_till: Date.UTC(2099, 2, 10, 18, 30) / 1000,
        entity_id: F.OPEN_LEAD_ID,
        entity_type: "leads",
        responsible_user_id: 504200,
      },
    ]);
    expect(res.data.taskId).toBe(4745251);
    expect(res.data.summary).toBe(
      'Created a follow-up task "Call Ana about the annual plan" on the lead "Acme – annual plan", due 2099-03-10 15:30 America/Sao_Paulo, assigned to the responsible user.',
    );
  });

  it("defaults to a follow-up on the contact, due tomorrow at end of day", async () => {
    const { calls } = mockFetch(F.accountRoutes());
    const res = await server.call(
      "kommo_create_task",
      { phone: "+55 (11) 98765-4321", text: "Send the catalog", type: "meeting" },
      verified({ phone: "+5511987654321" }),
    );
    expect(res.isError).toBe(false);
    const body = writes(calls)[0].body[0];
    expect(body).toMatchObject({
      task_type_id: 2,
      entity_id: F.ANA_ID,
      entity_type: "contacts",
      responsible_user_id: 504141,
    });
    expect(body.complete_till).toBeGreaterThan(Date.now() / 1000);
    expect(res.data.readAs).toMatch(/23:59 UTC \(end of day/);
  });

  it("refuses an unknown task type or a past deadline before any request", async () => {
    const { calls } = mockFetch(F.accountRoutes());
    const badType = await server.call("kommo_create_task", {
      email: "ana@acme.com",
      text: "x",
      type: "lunch",
    });
    expect(error(badType).code).toBe("BAD_INPUT");
    const past = await server.call("kommo_create_task", {
      email: "ana@acme.com",
      text: "x",
      due_date: "2001-01-01",
    });
    expect(error(past).code).toBe("BAD_INPUT");
    expect(error(past).message).toMatch(/in the past/);
    expect(calls).toEqual([]);
  });

  it("returns NOT_FOUND when nobody has that phone", async () => {
    const { calls } = mockFetch(F.accountRoutes());
    const res = await server.call("kommo_create_task", { phone: "+1 415 555 0000", text: "x" });
    expect(error(res).code).toBe("NOT_FOUND");
    expect(writes(calls)).toEqual([]);
  });

  it("reports OUTCOME_UNKNOWN when Kommo fails while saving, without retrying", async () => {
    let posts = 0;
    mockFetch(
      F.accountRoutes({
        extra: [
          {
            method: "POST",
            path: "/api/v4/tasks",
            reply: () => {
              posts += 1;
              return { status: 500, body: "" };
            },
          },
        ],
      }),
    );
    const res = await server.call("kommo_create_task", { email: "ana@acme.com", text: "x" });
    expect(error(res).code).toBe("OUTCOME_UNKNOWN");
    expect(posts).toBe(1);
  });
});
