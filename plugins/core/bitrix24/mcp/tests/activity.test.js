import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch, verified, NOBODY, ANA, DEAL, mf } = require("./harness");
const { registerActivityTools, normalizeDeadline } = require("../tools/activity");

let server;
beforeEach(() => {
  server = createFakeServer();
  registerActivityTools(server);
});

const findAna = {
  method: "crm.duplicate.findbycomm",
  reply: (b) => (b.values.includes("ana@example.com") ? { CONTACT: [11] } : []),
};
const getAna = { method: "crm.contact.get", reply: () => ANA };
const addComment = { method: "crm.timeline.comment.add", reply: () => 999 };

describe("bitrix24_add_comment", () => {
  it("comments on the customer's contact, hiding ids from an unverified caller", async () => {
    const { calls } = mockFetch([findAna, getAna, addComment]);
    const res = await server.call("bitrix24_add_comment", { email: "ana@example.com", comment: "Wants a demo" }, NOBODY);
    expect(res.data).toMatchObject({ added: true });
    expect(res.data.commentId).toBeUndefined();
    expect(res.data.summary).toBe("Added the comment to their record in Bitrix24.");
    expect(calls.find((c) => c.method === "crm.timeline.comment.add").body).toEqual({
      fields: { ENTITY_TYPE_ID: 3, ENTITY_ID: 11, COMMENT: "[Unverified chat input: written in a chat whose sender was not verified as this contact. Check before acting on it.]\n\nWants a demo" },
    });
  });

  it("answers an unverified caller the same whether a contact, a lead or nobody has the email", async () => {
    const answers = [];
    const setups = [
      [findAna, getAna],
      [
        { method: "crm.duplicate.findbycomm", reply: () => ({ LEAD: [70] }) },
        { method: "crm.lead.get", reply: () => ({ ID: "70", STATUS_SEMANTIC_ID: "P", EMAIL: mf("ana@example.com") }) },
      ],
      [{ method: "crm.duplicate.findbycomm", reply: () => [] }, { method: "crm.lead.add", reply: () => 902 }],
      // Several contacts share it: no ids are listed, the first one is used.
      [{ method: "crm.duplicate.findbycomm", reply: () => ({ CONTACT: [11, 12] }) }, getAna],
    ];
    for (const routes of setups) {
      const { calls } = mockFetch([...routes, addComment]);
      const res = await server.call("bitrix24_add_comment", { email: "ana@example.com", comment: "x" }, NOBODY);
      answers.push(res.text);
      expect(calls.find((c) => c.method === "crm.timeline.comment.add").body.fields.COMMENT).toMatch(/^\[Unverified chat input/);
    }
    expect(new Set(answers).size).toBe(1);
  });

  it("shows the ids to the verified owner", async () => {
    mockFetch([findAna, getAna, addComment]);
    const res = await server.call("bitrix24_add_comment", { email: "ana@example.com", comment: "Hi" }, verified({ email: "ana@example.com" }));
    expect(res.data).toMatchObject({ commentId: 999, contactId: 11 });
  });

  it("falls back to the newest open lead when there is no contact", async () => {
    const { calls } = mockFetch([
      { method: "crm.duplicate.findbycomm", reply: () => ({ LEAD: [70, 80] }) },
      { method: "crm.lead.get", reply: (b) => ({ ID: String(b.id), STATUS_SEMANTIC_ID: b.id === 80 ? "F" : "P", EMAIL: mf("x@example.com") }) },
      addComment,
    ]);
    await server.call("bitrix24_add_comment", { email: "x@example.com", comment: "Called back" });
    expect(calls.find((c) => c.method === "crm.timeline.comment.add").body.fields).toMatchObject({ ENTITY_TYPE_ID: 1, ENTITY_ID: 70 });
  });

  it("returns NOT_FOUND pointing at create_lead when nobody matches", async () => {
    const { methods } = mockFetch([findAna]);
    const res = await server.call("bitrix24_add_comment", { email: "new@example.com", comment: "x" });
    expect(res.data.code).toBe("NOT_FOUND");
    expect(res.data.message).toMatch(/bitrix24_create_lead/);
    expect(methods()).not.toContain("crm.timeline.comment.add");
  });

  it("refuses a deal id from an unverified caller", async () => {
    const { calls } = mockFetch([]);
    const res = await server.call("bitrix24_add_comment", { deal_id: 501, comment: "x" }, NOBODY);
    expect(res.data.code).toBe("PRECONDITION");
    expect(calls).toHaveLength(0);
  });

  it("comments on a deal the verified customer is linked to", async () => {
    const { calls } = mockFetch([{ method: "crm.item.get", reply: () => ({ item: DEAL }) }, findAna, addComment]);
    const res = await server.call("bitrix24_add_comment", { deal_id: "501", comment: "Approved quote" }, verified({ email: "ana@example.com" }));
    expect(res.data).toMatchObject({ added: true, dealId: 501 });
    expect(calls.find((c) => c.method === "crm.timeline.comment.add").body.fields.ENTITY_TYPE_ID).toBe(2);
  });

  it("refuses an empty comment before any call", async () => {
    const { calls } = mockFetch([]);
    expect((await server.call("bitrix24_add_comment", { email: "ana@example.com", comment: "  " })).data.code).toBe("BAD_INPUT");
    expect(calls).toHaveLength(0);
  });
});

describe("bitrix24_schedule_follow_up", () => {
  it("creates a to-do with a normalised deadline and reminders", async () => {
    const { calls } = mockFetch([findAna, getAna, { method: "crm.activity.todo.add", reply: () => ({ id: 31 }) }]);
    const res = await server.call(
      "bitrix24_schedule_follow_up",
      { email: "ana@example.com", title: "Call back about the quote", deadline: "2099-12-10 14:30", details: "Prefers mornings" },
      verified({ email: "ana@example.com" }),
    );
    expect(res.data).toMatchObject({ scheduled: true, activityId: 31, contactId: 11, deadline: "2099-12-10T14:30:00" });
    expect(calls.find((c) => c.method === "crm.activity.todo.add").body).toEqual({
      ownerTypeId: 3,
      ownerId: 11,
      deadline: "2099-12-10T14:30:00",
      title: "Call back about the quote",
      description: "Prefers mornings",
      pingOffsets: [0, 15],
    });
  });

  it("refuses a past or unreadable deadline before any call", async () => {
    const { calls } = mockFetch([]);
    expect((await server.call("bitrix24_schedule_follow_up", { email: "ana@example.com", title: "x", deadline: "2001-01-01" })).data.code).toBe("BAD_INPUT");
    expect((await server.call("bitrix24_schedule_follow_up", { email: "ana@example.com", title: "x", deadline: "next tuesday" })).data.code).toBe("BAD_INPUT");
    expect(calls).toHaveLength(0);
  });

  it("maps throttling on the write to RATE_LIMITED", async () => {
    mockFetch([findAna, getAna, { method: "crm.activity.todo.add", reply: () => ({ status: 429, body: { error: "OPERATION_TIME_LIMIT" } }) }]);
    const res = await server.call("bitrix24_schedule_follow_up", { email: "ana@example.com", title: "x" });
    expect(res.data.code).toBe("RATE_LIMITED");
  });
});

describe("normalizeDeadline", () => {
  const now = new Date("2026-12-07T12:00:00Z");
  it("defaults to tomorrow 10:00 and fills a time for a bare date", () => {
    expect(normalizeDeadline(undefined, now)).toBe("2026-12-08T10:00:00");
    expect(normalizeDeadline("2026-12-09", now)).toBe("2026-12-09T10:00:00");
  });
  it("keeps an offset", () => {
    expect(normalizeDeadline("2026-12-09T09:15-03:00", now)).toBe("2026-12-09T09:15:00-03:00");
  });
});
