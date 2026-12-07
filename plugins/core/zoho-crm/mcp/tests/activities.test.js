/**
 * zoho_crm_add_note and zoho_crm_create_task against a stubbed Zoho CRM.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch, verified, NOBODY } = require("./harness");
const { registerActivityTools } = require("../tools/activities");
const { resetCaches } = require("../lib/zoho");
const { todayIn, parseDate } = require("../lib/format");
const F = require("./fixtures");

let server;
beforeEach(() => {
  process.env.ZOHO_CRM_API_DOMAIN = "https://www.zohoapis.com";
  process.env.ZOHO_CRM_ACCESS_TOKEN = "tok";
  resetCaches();
  server = createFakeServer();
  registerActivityTools(server);
});

const error = (res) => JSON.parse(res.text);
const writes = (calls) => calls.filter((c) => c.method !== "GET");
const ANA = verified({ email: "ana@acme.com" });

describe("zoho_crm_add_note", () => {
  it("adds a note to the contact with that email, for any visitor, without naming them", async () => {
    const { calls } = mockFetch(F.accountRoutes());
    const res = await server.call(
      "zoho_crm_add_note",
      { email: "ana@acme.com", note: "Asked about SSO.", title: "SSO" },
      NOBODY,
    );
    const [post] = writes(calls);
    expect(post.path).toBe("/crm/v8/Notes");
    expect(post.body).toEqual({
      data: [
        {
          Parent_Id: { module: { api_name: "Contacts" }, id: F.CONTACT_ID },
          Note_Title: "SSO",
          Note_Content:
            "[Unverified chat input: written in a chat whose sender was not verified as this contact. Check before acting on it.]\n\nAsked about SSO.",
        },
      ],
    });
    expect(res.data.summary).toBe("Added the note on their record in Zoho CRM.");
  });

  it("answers an unverified visitor the same whether or not anyone has the email", async () => {
    const answers = [];
    for (const contacts of [[], undefined]) {
      const { calls } = mockFetch(F.accountRoutes(contacts ? { contacts } : {}));
      const res = await server.call(
        "zoho_crm_add_note",
        { email: "ana@acme.com", note: "hi" },
        NOBODY,
      );
      answers.push(JSON.stringify({ ...res.data, noteId: undefined }));
      if (contacts) {
        // Nobody had it: a lead is created to carry the note.
        expect(writes(calls).map((c) => c.path)).toEqual(["/crm/v8/Leads", "/crm/v8/Notes"]);
        expect(writes(calls)[0].body.data[0]).toEqual({
          Last_Name: "ana@acme.com",
          Email: "ana@acme.com",
        });
      }
    }
    expect(answers[0]).toBe(answers[1]);
  });

  it("attaches to the customer's deal when they are verified", async () => {
    const { calls } = mockFetch(F.accountRoutes());
    const res = await server.call(
      "zoho_crm_add_note",
      { email: "ana@acme.com", deal: "annual plan", note: "Agreed to 10% more seats." },
      ANA,
    );
    expect(writes(calls)[0].body.data[0].Parent_Id).toEqual({
      module: { api_name: "Deals" },
      id: F.DEAL_ID,
    });
    expect(res.data.summary).toBe('Added the note on the deal "Acme – annual plan" in Zoho CRM.');
  });

  it("refuses a deal for an unverified visitor before any request", async () => {
    const { calls } = mockFetch(F.accountRoutes());
    const res = await server.call(
      "zoho_crm_add_note",
      { email: "ana@acme.com", deal: "annual plan", note: "x" },
      NOBODY,
    );
    expect(error(res).code).toBe("PRECONDITION");
    expect(calls).toEqual([]);
  });

  it("points staff to create_lead when nobody has that email", async () => {
    const { calls } = mockFetch(F.accountRoutes({ contacts: [] }));
    const res = await server.call("zoho_crm_add_note", { email: "x@y.com", note: "hi" });
    expect(error(res).code).toBe("NOT_FOUND");
    expect(error(res).message).toMatch(/zoho_crm_create_lead/);
    expect(writes(calls)).toEqual([]);
  });

  it("needs note text", async () => {
    const res = await server.call("zoho_crm_add_note", { email: "ana@acme.com", note: "  " });
    expect(error(res).code).toBe("BAD_INPUT");
  });

  it("maps a rate limit that does not clear to RATE_LIMITED", async () => {
    mockFetch([
      {
        path: /.*/,
        reply: () => ({
          status: 429,
          body: { code: "TOO_MANY_REQUESTS" },
          headers: { "retry-after": "0" },
        }),
      },
    ]);
    const res = await server.call("zoho_crm_add_note", { email: "ana@acme.com", note: "x" });
    expect(error(res).code).toBe("RATE_LIMITED");
  }, 15000);
});

describe("zoho_crm_create_task", () => {
  it("creates a follow-up on the contact, due tomorrow in the CRM's time zone by default", async () => {
    const { calls } = mockFetch(F.accountRoutes());
    const res = await server.call(
      "zoho_crm_create_task",
      {
        email: "ana@acme.com",
        subject: "Call Ana back",
        priority: "alta",
        description: "About renewal",
      },
      ANA,
    );
    const tomorrow = parseDate("tomorrow", todayIn("America/Sao_Paulo"));
    const [post] = writes(calls);
    expect(post.path).toBe("/crm/v8/Tasks");
    expect(post.body.data[0]).toEqual({
      Subject: "Call Ana back",
      Due_Date: tomorrow,
      Priority: "High",
      Description: "About renewal",
      Who_Id: { id: F.CONTACT_ID },
    });
    expect(res.data.summary).toBe(
      `Created the task "Call Ana back" on Ana Lima's contact, due ${tomorrow} (America/Sao_Paulo).`,
    );
  });

  it("links a lead through What_Id and $se_module", async () => {
    const { calls } = mockFetch(F.accountRoutes({ contacts: [], leads: [F.lead()] }));
    await server.call(
      "zoho_crm_create_task",
      { email: "bruno@beta.io", subject: "Send quote", due_date: "2027-02-01" },
      NOBODY,
    );
    expect(writes(calls)[0].body.data[0]).toEqual({
      Subject: "[Unverified chat input] Send quote",
      Description:
        "[Unverified chat input: written in a chat whose sender was not verified as this contact. Check before acting on it.]\n\nSend quote",
      Due_Date: "2027-02-01",
      What_Id: { id: F.LEAD_ID },
      $se_module: "Leads",
    });
  });

  it("links the contact and the deal together", async () => {
    const { calls } = mockFetch(F.accountRoutes());
    await server.call(
      "zoho_crm_create_task",
      { email: "ana@acme.com", subject: "Prepare contract", deal: "annual" },
      ANA,
    );
    expect(writes(calls)[0].body.data[0]).toMatchObject({
      Who_Id: { id: F.CONTACT_ID },
      What_Id: { id: F.DEAL_ID },
      $se_module: "Deals",
    });
  });

  it("refuses an unreadable date or priority before writing", async () => {
    const { calls } = mockFetch(F.accountRoutes());
    const badDate = await server.call("zoho_crm_create_task", {
      email: "ana@acme.com",
      subject: "x",
      due_date: "someday",
    });
    expect(error(badDate).code).toBe("BAD_INPUT");
    expect(error(badDate).details.field).toBe("due_date");
    const badPriority = await server.call("zoho_crm_create_task", {
      email: "ana@acme.com",
      subject: "x",
      priority: "asap!!",
    });
    expect(error(badPriority).code).toBe("BAD_INPUT");
    expect(writes(calls)).toEqual([]);
  });

  it("falls back to UTC when the org time zone cannot be read", async () => {
    const { calls } = mockFetch(
      F.accountRoutes({
        extra: [
          { path: "/crm/v8/org", reply: () => ({ status: 403, body: { code: "NO_PERMISSION" } }) },
        ],
      }),
    );
    const res = await server.call("zoho_crm_create_task", { email: "ana@acme.com", subject: "x" });
    expect(res.isError).toBe(false);
    expect(writes(calls)[0].body.data[0].Due_Date).toBe(parseDate("tomorrow", todayIn("UTC")));
  });
});
