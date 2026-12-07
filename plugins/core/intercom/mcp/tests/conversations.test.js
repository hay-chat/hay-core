import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch, verified, NOBODY } = require("./harness");
const { ME, contact, conversation, TEAMS, ADMINS, TAGS } = require("./fixtures");
const { registerConversationTools, snoozeUntil } = require("../tools/conversations");
const { resetCache } = require("../lib/intercom");

let server;
beforeEach(() => {
  process.env.INTERCOM_ACCESS_TOKEN = "tok";
  delete process.env.INTERCOM_REGION;
  delete process.env.INTERCOM_HANDOFF_TEAM;
  resetCache();
  server = createFakeServer();
  registerConversationTools(server);
});

const CONV = "/conversations/215467893";

/** Routes every conversation test needs; `extra` routes come first so they win. */
function routes(extra = [], conv = conversation()) {
  return [
    ...extra,
    { path: "/me", reply: () => ME },
    { path: "/teams", reply: () => TEAMS },
    { path: "/admins", reply: () => ADMINS },
    { path: "/tags", reply: () => TAGS },
    {
      method: "POST",
      path: "/tags",
      reply: (ctx) => ({ type: "tag", id: "900", name: ctx.body.name }),
    },
    { path: CONV, reply: () => conv },
    { path: /^\/contacts\/[^/]+$/, reply: () => contact() },
    { method: "POST", path: `${CONV}/reply`, reply: () => conversation() },
    { method: "POST", path: `${CONV}/parts`, reply: () => conversation() },
    { method: "POST", path: `${CONV}/tags`, reply: (ctx) => ({ type: "tag", id: ctx.body.id }) },
  ];
}

const writes = (calls) =>
  calls.filter((c) => c.method !== "GET").map((c) => `${c.method} ${c.path}`);
const errorOf = (res) => JSON.parse(res.text);

describe("intercom_get_conversation", () => {
  it("returns status, assignee and plain-text messages; notes only for staff", async () => {
    const { calls } = mockFetch(routes());
    const res = await server.call("intercom_get_conversation", { conversation_id: "#215467893" });
    expect(calls[0].query.get("display_as")).toBe("plaintext");
    expect(res.data.summary).toBe(
      "Conversation 215467893 is open, assigned to Support, waiting for a reply since 2024-12-19T09:20:00.000Z.",
    );
    expect(res.data.conversation.messages.map((m) => m.text)).toEqual([
      "Sorry to hear that! Can you send a photo?",
      "Customer had two broken items last month",
    ]);
    expect(res.data.conversation.messages[1].kind).toBe("internal note");

    const asCustomer = await server.call(
      "intercom_get_conversation",
      { conversation_id: "215467893" },
      verified({ email: "ana@example.com" }),
    );
    expect(asCustomer.data.conversation.messages.map((m) => m.kind)).toEqual([undefined]);
  });

  it("shows a customer only the part types they saw, never notes or unknown types", async () => {
    const parts = (types) => ({
      type: "conversation_part.list",
      conversation_parts: types.map((part_type, i) => ({
        id: String(i),
        part_type,
        body: `${part_type} body`,
        author: { type: "admin", name: "Maria" },
        created_at: 1734600000 + i,
      })),
    });
    const conv = conversation({
      conversation_parts: parts([
        "comment",
        "note",
        "note_and_reopen",
        "assignment",
        "unknown",
        "close",
      ]),
    });
    mockFetch(routes([], conv));
    const res = await server.call(
      "intercom_get_conversation",
      { conversation_id: "215467893" },
      verified({ email: "ana@example.com" }),
    );
    expect(res.data.conversation.messages.map((m) => m.text)).toEqual([
      "comment body",
      "close body",
    ]);
  });

  it("accepts an inbox link and maps 404 to NOT_FOUND", async () => {
    mockFetch([
      { path: "/conversations/999", reply: () => ({ status: 404, body: { errors: [] } }) },
    ]);
    const res = await server.call("intercom_get_conversation", {
      conversation_id: "https://app.intercom.com/a/inbox/abc/inbox/conversation/999",
    });
    expect(errorOf(res)).toMatchObject({ code: "NOT_FOUND" });
    expect(res.text).toMatch(/intercom_find_customer/);
  });

  it("refuses a conversation that is not the verified customer's, and unverified callers", async () => {
    mockFetch(
      routes([
        {
          path: /^\/contacts\/[^/]+$/,
          reply: () => contact({ email: "ana@example.com", phone: null }),
        },
      ]),
    );
    const other = await server.call(
      "intercom_get_conversation",
      { conversation_id: "215467893" },
      verified({ email: "bob@example.com" }),
    );
    expect(errorOf(other).code).toBe("PRECONDITION");
    const nobody = await server.call(
      "intercom_get_conversation",
      { conversation_id: "215467893" },
      NOBODY,
    );
    expect(errorOf(nobody).code).toBe("PRECONDITION");
  });

  it("matches a phone-verified customer through the contact's phone", async () => {
    mockFetch(routes());
    const res = await server.call(
      "intercom_get_conversation",
      { conversation_id: "215467893" },
      verified({ phone: "+351 912 345 678" }),
    );
    expect(res.isError).toBe(false);
  });
});

describe("intercom_hand_off_to_team", () => {
  const args = {
    email: "ana@example.com",
    customer_message: "My mug arrived broken, I want a refund",
    summary: "Order #1001, mug broken in transit.\nCustomer sent a photo.",
    team: "billing",
    tags: "refund, vip",
  };

  it("opens the conversation as the customer, notes, assigns and tags it, in that order", async () => {
    const { calls } = mockFetch(
      routes([
        { method: "POST", path: "/contacts/search", reply: () => ({ data: [contact()] }) },
        {
          method: "POST",
          path: "/conversations",
          reply: () => ({ type: "user_message", conversation_id: "215467893" }),
        },
      ]),
    );
    const res = await server.call("intercom_hand_off_to_team", args);
    expect(res.isError).toBe(false);
    expect(writes(calls)).toEqual([
      "POST /contacts/search",
      "POST /conversations",
      `POST ${CONV}/reply`,
      `POST ${CONV}/parts`,
      "POST /tags",
      "POST /tags",
      `POST ${CONV}/tags`,
      `POST ${CONV}/tags`,
      `POST ${CONV}/tags`,
    ]);
    const open = calls.find((c) => c.path === "/conversations" && c.method === "POST");
    expect(open.body).toEqual({
      from: { type: "user", id: "6762f14a1bb69f9f2193bbb3" },
      body: "My mug arrived broken, I want a refund",
    });
    const note = calls.find((c) => c.path === `${CONV}/reply`);
    expect(note.body).toEqual({
      message_type: "note",
      type: "admin",
      admin_id: "991267459",
      body: "<p>Order #1001, mug broken in transit.</p><p>Customer sent a photo.</p>",
    });
    const assignment = calls.find((c) => c.path === `${CONV}/parts`);
    expect(assignment.body).toEqual({
      message_type: "assignment",
      type: "team",
      admin_id: "991267459",
      assignee_id: "5017692",
    });
    // "refund" matched the existing "Refund" tag; the other two were created.
    const tagIds = calls.filter((c) => c.path === `${CONV}/tags`).map((c) => c.body.id);
    expect(tagIds).toEqual(["900", "102", "900"]);
    expect(res.data).toMatchObject({
      conversationId: "215467893",
      createdContact: false,
      assignedTo: "Billing (team)",
    });
    expect(res.data.summary).toBe(
      "Handed off to Billing in Intercom (conversation 215467893). The team will reply to ana@example.com from Intercom.",
    );
  });

  it("creates a lead for an unknown customer and uses the configured hand-off team", async () => {
    process.env.INTERCOM_HANDOFF_TEAM = "Support";
    const { calls } = mockFetch(
      routes([
        { method: "POST", path: "/contacts/search", reply: () => ({ data: [] }) },
        {
          method: "POST",
          path: "/contacts",
          reply: (ctx) => ({ ...contact({ id: "newlead", role: "lead" }), ...ctx.body }),
        },
        { method: "POST", path: "/conversations", reply: () => ({ conversation_id: "215467893" }) },
      ]),
    );
    const res = await server.call("intercom_hand_off_to_team", {
      phone: "+351912345678",
      name: "Ana",
      customer_message: "Help",
      summary: "Needs help",
    });
    const created = calls.find((c) => c.path === "/contacts" && c.method === "POST");
    expect(created.body).toEqual({ role: "lead", phone: "+351912345678", name: "Ana" });
    expect(calls.find((c) => c.path === "/conversations").body.from).toEqual({
      type: "lead",
      id: "newlead",
    });
    expect(res.data).toMatchObject({ createdContact: true, assignedTo: "Support (team)" });
  });

  it("hands an unverified caller off as a new lead, never as the existing contact, and marks it", async () => {
    const { calls } = mockFetch(
      routes([
        { method: "POST", path: "/contacts/search", reply: () => ({ data: [contact()] }) },
        {
          method: "POST",
          path: "/contacts",
          reply: (ctx) => ({ ...contact({ id: "newlead", role: "lead" }), ...ctx.body }),
        },
        { method: "POST", path: "/conversations", reply: () => ({ conversation_id: "215467893" }) },
      ]),
    );
    const res = await server.call(
      "intercom_hand_off_to_team",
      { ...args, team: undefined },
      NOBODY,
    );
    expect(calls.some((c) => c.path === "/contacts/search")).toBe(false);
    expect(calls.find((c) => c.path === "/contacts" && c.method === "POST").body).toEqual({
      role: "lead",
      email: "ana@example.com",
    });
    expect(calls.find((c) => c.path === "/conversations").body.from).toEqual({
      type: "lead",
      id: "newlead",
    });
    expect(calls.find((c) => c.path === `${CONV}/reply`).body.body).toMatch(
      /^<p>Identity not verified/,
    );
    const tagNames = calls
      .filter((c) => c.path === "/tags" && c.method === "POST")
      .map((c) => c.body.name);
    expect(tagNames).toContain("hay_identity_unverified");
    expect(res.data).toMatchObject({ createdContact: true, identityVerified: false });
  });

  it("refuses before writing when the team is unknown or ambiguous, or no contact detail is given", async () => {
    const { calls } = mockFetch(routes());
    const unknown = await server.call("intercom_hand_off_to_team", { ...args, team: "Sales" });
    expect(errorOf(unknown).code).toBe("NOT_FOUND");
    expect(unknown.text).toMatch(/intercom_list_teams/);

    const ambiguous = await server.call("intercom_hand_off_to_team", { ...args, team: "s" });
    expect(errorOf(ambiguous).code).toBe("BAD_INPUT");
    expect(errorOf(ambiguous).details.matches.length).toBeGreaterThan(1);

    const noContact = await server.call("intercom_hand_off_to_team", { ...args, email: undefined });
    expect(errorOf(noContact).code).toBe("BAD_INPUT");
    expect(writes(calls)).toEqual([]);
  });

  it("does not let a verified customer hand off as someone else", async () => {
    const { calls } = mockFetch(routes());
    const res = await server.call(
      "intercom_hand_off_to_team",
      args,
      verified({ email: "bob@example.com" }),
    );
    expect(errorOf(res).code).toBe("PRECONDITION");
    expect(writes(calls)).toEqual([]);
  });

  it("reports later steps that failed as warnings once the conversation exists", async () => {
    mockFetch(
      routes([
        { method: "POST", path: "/contacts/search", reply: () => ({ data: [contact()] }) },
        { method: "POST", path: "/conversations", reply: () => ({ conversation_id: "215467893" }) },
        {
          method: "POST",
          path: `${CONV}/parts`,
          reply: () => ({ status: 403, body: { errors: [{ code: "action_forbidden" }] } }),
        },
      ]),
    );
    const res = await server.call("intercom_hand_off_to_team", args);
    expect(res.isError).toBe(false);
    expect(res.data.assignedTo).toBeUndefined();
    expect(res.data.warnings).toHaveLength(1);
    expect(res.data.warnings[0]).toMatch(/^assignment:/);
  });

  it("returns OUTCOME_UNKNOWN when opening the conversation fails with a 5xx", async () => {
    mockFetch(
      routes([
        { method: "POST", path: "/contacts/search", reply: () => ({ data: [contact()] }) },
        { method: "POST", path: "/conversations", reply: () => ({ status: 502, body: {} }) },
      ]),
    );
    const res = await server.call("intercom_hand_off_to_team", args);
    expect(errorOf(res).code).toBe("OUTCOME_UNKNOWN");
  });
});

describe("notes, replies, assignment and tags", () => {
  it("adds an internal note as the connected teammate", async () => {
    const { calls } = mockFetch(routes());
    const res = await server.call("intercom_add_note", {
      conversation_id: "215467893",
      note: "Refund approved <b>",
    });
    expect(res.data.summary).toBe("Added an internal note to conversation 215467893.");
    expect(calls.find((c) => c.path === `${CONV}/reply`).body).toEqual({
      message_type: "note",
      type: "admin",
      admin_id: "991267459",
      body: "<p>Refund approved &lt;b&gt;</p>",
    });
  });

  it("replies to the customer with a comment", async () => {
    const { calls } = mockFetch(routes());
    const res = await server.call("intercom_reply_to_customer", {
      conversation_id: "215467893",
      message: "Your refund is on its way.",
    });
    expect(res.data.summary).toBe("Replied to the customer in conversation 215467893.");
    expect(calls.find((c) => c.path === `${CONV}/reply`).body.message_type).toBe("comment");
  });

  it("never writes on a conversation the caller may not touch, or with an empty text", async () => {
    const { calls } = mockFetch(routes());
    const nobody = await server.call(
      "intercom_reply_to_customer",
      { conversation_id: "215467893", message: "hi" },
      NOBODY,
    );
    expect(errorOf(nobody).code).toBe("PRECONDITION");
    const empty = await server.call("intercom_add_note", {
      conversation_id: "215467893",
      note: "  ",
    });
    expect(errorOf(empty).code).toBe("BAD_INPUT");
    const badId = await server.call("intercom_add_note", { conversation_id: "abc", note: "x" });
    expect(errorOf(badId).code).toBe("BAD_INPUT");
    expect(writes(calls)).toEqual([]);
  });

  it("assigns to a teammate by email, then leaves the note", async () => {
    const { calls } = mockFetch(routes());
    const res = await server.call("intercom_assign_conversation", {
      conversation_id: "215467893",
      assignee: "JOAO@store.test",
      note: "VIP, please call back",
    });
    expect(res.data.summary).toBe("Assigned conversation 215467893 to João Souza.");
    expect(writes(calls)).toEqual([`POST ${CONV}/parts`, `POST ${CONV}/reply`]);
    expect(calls.find((c) => c.path === `${CONV}/parts`).body).toMatchObject({
      type: "admin",
      assignee_id: "42",
    });
  });

  it("matches teammate names without accents", async () => {
    mockFetch(routes());
    const res = await server.call("intercom_assign_conversation", {
      conversation_id: "215467893",
      assignee: "joao souza",
    });
    expect(res.data.assignedTo).toEqual({ type: "admin", name: "João Souza" });
  });

  it("tags with existing and new tags", async () => {
    const { calls } = mockFetch(routes());
    const res = await server.call("intercom_tag_conversation", {
      conversation_id: "215467893",
      tags: "REFUND, damaged",
    });
    expect(res.data.tags).toEqual(["Refund", "damaged"]);
    expect(
      calls.filter((c) => c.path === "/tags" && c.method === "POST").map((c) => c.body),
    ).toEqual([{ name: "damaged" }]);
  });
});

describe("intercom_set_conversation_status", () => {
  it("closes with a closing message", async () => {
    const { calls } = mockFetch(routes());
    const res = await server.call("intercom_set_conversation_status", {
      conversation_id: "215467893",
      status: "Resolved",
      message: "Glad we could help!",
    });
    expect(res.data).toMatchObject({ status: "closed", previousStatus: "open" });
    expect(calls.find((c) => c.path === `${CONV}/parts`).body).toEqual({
      message_type: "close",
      type: "admin",
      admin_id: "991267459",
      body: "Glad we could help!",
    });
  });

  it("snoozes for a number of hours", async () => {
    const { calls } = mockFetch(routes());
    const before = Math.floor(Date.now() / 1000);
    const res = await server.call("intercom_set_conversation_status", {
      conversation_id: "215467893",
      status: "snooze",
      snooze_hours: 24,
    });
    const body = calls.find((c) => c.path === `${CONV}/parts`).body;
    expect(body.message_type).toBe("snoozed");
    expect(body.snoozed_until - before).toBeGreaterThanOrEqual(86399);
    expect(res.data.summary).toMatch(/^Snoozed conversation 215467893 until /);
  });

  it("does nothing when the conversation is already in that state", async () => {
    const { calls } = mockFetch(routes([], conversation({ state: "closed", open: false })));
    const res = await server.call("intercom_set_conversation_status", {
      conversation_id: "215467893",
      status: "close",
    });
    expect(res.data.summary).toBe("Conversation 215467893 is already closed.");
    expect(writes(calls)).toEqual([]);
  });

  it("refuses an unknown status or a snooze in the past before calling Intercom", async () => {
    const { calls } = mockFetch(routes());
    const bad = await server.call("intercom_set_conversation_status", {
      conversation_id: "1",
      status: "delete",
    });
    expect(errorOf(bad).code).toBe("BAD_INPUT");
    const past = await server.call("intercom_set_conversation_status", {
      conversation_id: "1",
      status: "snooze",
      snooze_until: "2020-01-01T00:00:00Z",
    });
    expect(errorOf(past).code).toBe("BAD_INPUT");
    expect(calls).toHaveLength(0);
  });
});

describe("snoozeUntil", () => {
  const now = Date.parse("2026-12-07T10:00:00Z");
  it("reads a time without an offset as UTC and keeps an explicit offset", () => {
    expect(snoozeUntil({ until: "2026-12-08T09:00" }, now)).toBe(
      Date.parse("2026-12-08T09:00:00Z") / 1000,
    );
    expect(snoozeUntil({ until: "2026-12-08T09:00:00-03:00" }, now)).toBe(
      Date.parse("2026-12-08T12:00:00Z") / 1000,
    );
  });
  it("caps a snooze at 90 days", () => {
    expect(() => snoozeUntil({ hours: 24 * 91 }, now)).toThrow(/at most 90 days/);
  });
});

describe("intercom_list_teams", () => {
  it("lists teams with their members and who is away", async () => {
    mockFetch(routes());
    const res = await server.call("intercom_list_teams", {});
    expect(res.data.teams).toEqual([
      { name: "Support", members: ["Maria Silva", "João Souza"] },
      { name: "Billing", members: ["João Souza"] },
    ]);
    expect(res.data.teammates).toEqual([
      { name: "Maria Silva" },
      { name: "João Souza", away: true },
    ]);
  });
});
