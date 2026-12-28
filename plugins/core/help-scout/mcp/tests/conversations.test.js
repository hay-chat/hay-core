/**
 * The conversation tools end to end against a stubbed Help Scout API: which
 * requests they issue (in order), what they return, and what they refuse
 * before writing anything.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch, verified, NOBODY } = require("./harness");
const { registerConversationTools } = require("../tools/conversations");
const { resetTokenCache } = require("../lib/client");
const { resetHandoffCaps, MAX_PER_EMAIL, MAX_PER_PROCESS } = require("../lib/handoff-cap");
const { conversation, mailboxes, users, conversationList } = require("./fixtures");

const ID = 2391938111;
const LIST = "/v2/conversations";
const ONE = `/v2/conversations/${ID}`;

let server;
beforeEach(() => {
  process.env.HELPSCOUT_ACCESS_TOKEN = "tok";
  delete process.env.HELPSCOUT_DEFAULT_MAILBOX;
  resetTokenCache();
  resetHandoffCaps();
  server = createFakeServer();
  registerConversationTools(server);
});

const byNumber = (conv = conversation()) => ({
  path: LIST,
  reply: (ctx) => (ctx.query.get("number") ? conversationList([conv]) : conversationList([])),
});
const getOne = (conv = conversation()) => ({ path: ONE, reply: () => conv });
const trace = (calls) => calls.map((c) => `${c.method} ${c.path}`);
const writes = (calls) => calls.filter((c) => c.method !== "GET");

describe("helpscout_get_conversation", () => {
  it("finds a conversation by the number the customer typed and shows only what they saw", async () => {
    const { calls } = mockFetch([byNumber(), getOne()]);
    const res = await server.call(
      "helpscout_get_conversation",
      { conversation: "#1234" },
      verified({ email: "BEAR@acme.test" }),
    );
    expect(trace(calls)).toEqual([`GET ${LIST}`, `GET ${ONE}`]);
    expect(calls[0].query.get("number")).toBe("1234");
    expect(calls[0].query.get("status")).toBe("all");
    expect(calls[1].query.get("embed")).toBe("threads");
    expect(res.isError).toBe(false);
    const c = res.data.conversation;
    expect(c).toMatchObject({ number: 1234, status: "active", assignee: "Ana Lima", tags: ["refund"] });
    // Internal note, preview and staff link are hidden from the customer.
    expect(c.threads.map((t) => t.type)).toEqual(["message", "customer"]);
    expect(c.threads[1]).toMatchObject({ from: "customer", text: "Where is my refund & why?" });
    expect(c.threads[0].text).toBe("Hi Vernon,\nwe are on it.");
    expect(c.preview).toBeUndefined();
    expect(c.webUrl).toBeUndefined();
    expect(res.data.summary).toBe(
      'Conversation #1234 "Where is my refund?" is active, assigned to Ana Lima, tags: refund.',
    );
  });

  it("hides phone threads (the team's call logs) from a customer", async () => {
    const withCall = conversation();
    withCall._embedded.threads.push({
      id: 9,
      type: "phone",
      body: "Called Vernon, he sounded upset; offered 10% off",
      createdBy: { id: 4, type: "user", first: "Ana", last: "Lima" },
      createdAt: "2026-12-02T10:00:00Z",
    });
    mockFetch([byNumber(withCall), getOne(withCall)]);
    const res = await server.call(
      "helpscout_get_conversation",
      { conversation: "#1234" },
      verified({ email: "bear@acme.test" }),
    );
    expect(res.data.conversation.threads.map((t) => t.type)).not.toContain("phone");
    expect(res.text).not.toContain("offered 10% off");
  });

  it("shows staff the internal notes and the Help Scout link", async () => {
    mockFetch([byNumber(), getOne()]);
    const res = await server.call("helpscout_get_conversation", { conversation: "1234" });
    expect(res.data.conversation.threads.map((t) => t.type)).toEqual(["note", "message", "customer"]);
    expect(res.data.conversation.webUrl).toMatch(/secure\.helpscout\.net/);
  });

  it("opens a Help Scout link by its id", async () => {
    const { calls } = mockFetch([getOne()]);
    await server.call("helpscout_get_conversation", {
      conversation: `https://secure.helpscout.net/conversation/${ID}/1234/`,
    });
    expect(trace(calls)).toEqual([`GET ${ONE}`]);
  });

  it("refuses an unverified visitor before asking Help Scout, whatever email they give", async () => {
    const { calls } = mockFetch([byNumber(), getOne()]);
    const none = await server.call("helpscout_get_conversation", { conversation: "1234" }, NOBODY);
    expect(none.error).toMatchObject({ code: "PRECONDITION" });
    // A typed email is not proof: the argument is gone, and the right one opens nothing.
    const typed = await server.call(
      "helpscout_get_conversation",
      { conversation: "1234", customer_email: "bear@acme.test" },
      NOBODY,
    );
    expect(typed.error).toMatchObject({ code: "PRECONDITION" });
    expect(typed.text).not.toMatch(/bear@acme|refund/i);
    // Same answer whether or not the number exists: Help Scout was never called.
    expect(calls).toEqual([]);
  });

  it("refuses a verified customer on someone else's conversation", async () => {
    mockFetch([byNumber(), getOne()]);
    const res = await server.call(
      "helpscout_get_conversation",
      { conversation: "1234" },
      verified({ email: "someone@else.test" }),
    );
    expect(res.error).toMatchObject({ code: "PRECONDITION" });
    expect(res.text).not.toMatch(/bear@acme|refund/i);
  });

  it("says what to do when nothing matches, and rejects a non-number", async () => {
    mockFetch([
      { path: LIST, reply: () => conversationList([]) },
      { path: "/v2/conversations/999", reply: () => ({ status: 404, body: "" }) },
    ]);
    const missing = await server.call("helpscout_get_conversation", { conversation: "999" });
    expect(missing.error.code).toBe("NOT_FOUND");
    expect(missing.error.message).toMatch(/helpscout_find_customer/);

    const bad = await server.call("helpscout_get_conversation", { conversation: "my refund" });
    expect(bad.error.code).toBe("BAD_INPUT");
  });

  it("reports an expired connection", async () => {
    mockFetch([{ path: LIST, reply: () => ({ status: 401, body: { message: "Unauthorized" } }) }]);
    const res = await server.call("helpscout_get_conversation", { conversation: "1234" });
    expect(res.error.code).toBe("AUTH_FAILED");
  });
});

describe("helpscout_create_conversation", () => {
  const handoff = {
    customer_email: " Bear@Acme.test ",
    customer_name: "Vernon Bear",
    subject: "Refund for order 4127",
    summary: "Wants a refund for order 4127.\nChecked: delivered on 2 Dec.",
    customer_message: "I want my money back",
    tags: ["Refund", "refund"],
  };

  function routes(overrides = {}) {
    return [
      { path: "/v2/mailboxes", reply: () => overrides.mailboxes || mailboxes() },
      {
        method: "POST",
        path: LIST,
        reply: () =>
          overrides.create || { status: 201, body: null, headers: { "Resource-ID": String(ID) } },
      },
      {
        method: "POST",
        path: `${ONE}/notes`,
        reply: () => overrides.note || { status: 201, body: null, headers: { "Resource-ID": "5" } },
      },
      getOne(),
    ];
  }

  it("creates the conversation with the customer's message, then the summary note", async () => {
    const { calls } = mockFetch(routes());
    const res = await server.call("helpscout_create_conversation", handoff);
    expect(trace(calls)).toEqual([
      "GET /v2/mailboxes",
      `POST ${LIST}`,
      `POST ${ONE}/notes`,
      `GET ${ONE}`,
    ]);
    expect(calls[1].body).toEqual({
      subject: "Refund for order 4127",
      type: "email",
      mailboxId: 85,
      status: "active",
      customer: { email: "Bear@Acme.test", firstName: "Vernon", lastName: "Bear" },
      threads: [{ type: "customer", customer: { email: "Bear@Acme.test" }, text: "<p>I want my money back</p>" }],
      tags: ["hay-handoff", "refund"],
    });
    expect(calls[2].body.text).toBe(
      "<p>Handed off by the Hay.chat AI agent.</p><p>Wants a refund for order 4127.<br>Checked: delivered on 2 Dec.</p>",
    );
    expect(res.data).toMatchObject({ conversationId: ID, number: 1234, inbox: "Support", noteAdded: true });
    expect(res.data.summary).toBe(
      "Created Help Scout conversation #1234 in Support for Bear@Acme.test. The team will reply by email.",
    );
  });

  it(`stops after ${MAX_PER_EMAIL} hand-offs for one email in an hour`, async () => {
    const { calls } = mockFetch(routes());
    const open = (who) => server.call("helpscout_create_conversation", handoff, who);
    for (let i = 0; i < MAX_PER_EMAIL; i += 1) expect((await open(NOBODY)).isError).toBe(false);
    const res = await open(NOBODY);
    expect(res.error).toMatchObject({ code: "PRECONDITION", details: { reason: "HANDOFF_LIMIT" } });
    expect(calls.filter((c) => c.method === "POST" && c.path === LIST)).toHaveLength(MAX_PER_EMAIL);
    // The team is never capped.
    expect((await server.call("helpscout_create_conversation", handoff)).isError).toBe(false);
  });

  it(`holds unverified callers to ${MAX_PER_PROCESS} hand-offs an hour, whatever the email`, async () => {
    mockFetch(routes());
    const open = (email, who) =>
      server.call("helpscout_create_conversation", { ...handoff, customer_email: email }, who);
    for (let i = 0; i < MAX_PER_PROCESS; i += 1) {
      expect((await open(`u${i}@acme.test`, NOBODY)).isError).toBe(false);
    }
    expect((await open("fresh@acme.test", NOBODY)).error?.details.reason).toBe("HANDOFF_LIMIT");
    // A customer verified for their own email is not held by the shared ceiling.
    expect((await open("bear@acme.test", verified({ email: "bear@acme.test" }))).isError).toBe(false);
  });

  it("escapes HTML the agent wrote", async () => {
    const { calls } = mockFetch(routes());
    await server.call("helpscout_create_conversation", {
      ...handoff,
      customer_message: "<script>x</script> & more",
    });
    expect(calls[1].body.threads[0].text).toBe("<p>&lt;script&gt;x&lt;/script&gt; &amp; more</p>");
  });

  it("uses the configured inbox, matched by name, and asks when several match", async () => {
    const two = mailboxes([
      { id: 1, name: "Sales" },
      { id: 2, name: "Support EU" },
      { id: 3, name: "Support US" },
    ]);
    process.env.HELPSCOUT_DEFAULT_MAILBOX = "sales";
    let { calls } = mockFetch(routes({ mailboxes: two }));
    await server.call("helpscout_create_conversation", handoff);
    expect(calls[1].body.mailboxId).toBe(1);

    delete process.env.HELPSCOUT_DEFAULT_MAILBOX;
    ({ calls } = mockFetch(routes({ mailboxes: two })));
    const none = await server.call("helpscout_create_conversation", handoff);
    expect(none.error.code).toBe("PRECONDITION");
    expect(none.error.message).toMatch(/Sales, Support EU, Support US/);

    ({ calls } = mockFetch(routes({ mailboxes: two })));
    const ambiguous = await server.call("helpscout_create_conversation", { ...handoff, inbox: "support" });
    expect(ambiguous.error.details.matches.map((m) => m.id)).toEqual([2, 3]);
    expect(writes(calls)).toEqual([]);
  });

  it("refuses a bad email or another person's email for a verified customer, writing nothing", async () => {
    const { calls } = mockFetch(routes());
    const bad = await server.call("helpscout_create_conversation", { ...handoff, customer_email: "bear" });
    expect(bad.error.code).toBe("BAD_INPUT");
    const other = await server.call(
      "helpscout_create_conversation",
      handoff,
      verified({ email: "someone@else.test" }),
    );
    expect(other.error.code).toBe("PRECONDITION");
    expect(calls).toEqual([]);
  });

  it("lets an unverified visitor hand off, without posting in the email owner's name", async () => {
    const { calls } = mockFetch(routes());
    const res = await server.call("helpscout_create_conversation", handoff, NOBODY);
    expect(res.isError).toBe(false);
    expect(res.data.webUrl).toBeUndefined();
    expect(res.data.identityVerified).toBe(false);
    const created = calls[1].body;
    expect(created.tags).toEqual(["hay-handoff", "hay-identity-unverified", "refund"]);
    expect(created.threads[0].type).toBe("customer");
    expect(created.threads[0].text).not.toContain("money back");
    expect(calls[2].body.text).toContain("Identity not verified");
    expect(calls[2].body.text).toContain("I want my money back");
  });

  it("marks a hand-off as unverified when the verified customer has no email on file", async () => {
    const { calls } = mockFetch(routes());
    const res = await server.call(
      "helpscout_create_conversation",
      handoff,
      verified({ phone: "+55 11 91234-5678" }),
    );
    expect(res.data.identityVerified).toBe(false);
    expect(calls[1].body.tags).toContain("hay-identity-unverified");
  });

  it("still reports the conversation when the note fails, and says how to add it", async () => {
    mockFetch(routes({ note: { status: 403, body: { message: "Forbidden" } } }));
    const res = await server.call("helpscout_create_conversation", handoff);
    expect(res.data.noteAdded).toBe(false);
    expect(res.data.summary).toMatch(/helpscout_add_note on #1234/);
  });

  it("does not retry a create that failed with a 5xx: OUTCOME_UNKNOWN", async () => {
    const { calls } = mockFetch(routes({ create: { status: 500, body: { message: "oops" } } }));
    const res = await server.call("helpscout_create_conversation", handoff);
    expect(res.error.code).toBe("OUTCOME_UNKNOWN");
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
  });
});

describe("helpscout_add_note", () => {
  it("adds the note to the resolved conversation", async () => {
    const { calls } = mockFetch([
      byNumber(),
      { method: "POST", path: `${ONE}/notes`, reply: () => ({ status: 201, body: null }) },
    ]);
    const res = await server.call("helpscout_add_note", { conversation: "1234", text: "Called back" });
    expect(trace(calls)).toEqual([`GET ${LIST}`, `POST ${ONE}/notes`]);
    expect(calls[1].body).toEqual({ text: "<p>Called back</p>" });
    expect(res.data.summary).toBe("Added an internal note to conversation #1234.");
  });

  it("never writes on someone else's conversation", async () => {
    const { calls } = mockFetch([byNumber()]);
    const res = await server.call(
      "helpscout_add_note",
      { conversation: "1234", text: "x" },
      verified({ email: "other@x.test" }),
    );
    expect(res.error.code).toBe("PRECONDITION");
    expect(writes(calls)).toEqual([]);
  });

  it("accepts an unverified visitor who gives the conversation's email", async () => {
    mockFetch([
      byNumber(),
      { method: "POST", path: `${ONE}/notes`, reply: () => ({ status: 201, body: null }) },
    ]);
    const res = await server.call(
      "helpscout_add_note",
      { conversation: "1234", text: "x", customer_email: "BEAR@acme.test" },
      NOBODY,
    );
    expect(res.isError).toBe(false);
  });

  it("refuses an empty note", async () => {
    const res = await server.call("helpscout_add_note", { conversation: "1234", text: "  " });
    expect(res.error.code).toBe("BAD_INPUT");
  });
});

describe("helpscout_reply_to_customer", () => {
  it("replies to the conversation's customer and can set the status", async () => {
    const { calls } = mockFetch([
      byNumber(),
      { method: "POST", path: `${ONE}/reply`, reply: () => ({ status: 201, body: null }) },
    ]);
    const res = await server.call("helpscout_reply_to_customer", {
      conversation: "1234",
      text: "Your refund was sent.",
      status_after: "solved",
    });
    expect(calls[1].body).toEqual({
      customer: { id: 100 },
      text: "<p>Your refund was sent.</p>",
      status: "closed",
    });
    expect(res.data.summary).toBe(
      "Sent the reply on conversation #1234 to bear@acme.test; the conversation is now closed.",
    );
  });

  it("refuses an unverified visitor even with the conversation's email, sending nothing", async () => {
    const { calls } = mockFetch([byNumber()]);
    const res = await server.call(
      "helpscout_reply_to_customer",
      { conversation: "1234", text: "x", customer_email: "bear@acme.test" },
      NOBODY,
    );
    expect(res.error.code).toBe("PRECONDITION");
    expect(writes(calls)).toEqual([]);
  });

  it("saves a draft when asked", async () => {
    const { calls } = mockFetch([
      byNumber(),
      { method: "POST", path: `${ONE}/reply`, reply: () => ({ status: 201, body: null }) },
    ]);
    const res = await server.call("helpscout_reply_to_customer", {
      conversation: "1234",
      text: "Draft",
      draft: true,
    });
    expect(calls[1].body.draft).toBe(true);
    expect(res.data.summary).toMatch(/draft/);
  });

  it("checks the status before anything else and reports a locked conversation", async () => {
    let { calls } = mockFetch([byNumber()]);
    const bad = await server.call("helpscout_reply_to_customer", {
      conversation: "1234",
      text: "x",
      status_after: "archived",
    });
    expect(bad.error.code).toBe("BAD_INPUT");
    expect(calls).toEqual([]);

    ({ calls } = mockFetch([
      byNumber(),
      { method: "POST", path: `${ONE}/reply`, reply: () => ({ status: 412, body: {} }) },
    ]));
    const locked = await server.call("helpscout_reply_to_customer", { conversation: "1234", text: "x" });
    expect(locked.error.code).toBe("PRECONDITION");
  });
});

describe("helpscout_assign_conversation", () => {
  const team = users([
    { id: 4, firstName: "Ana", lastName: "Lima", email: "ana@store.test" },
    { id: 5, firstName: "Ana", lastName: "Souza", email: "souza@store.test" },
    { id: 6, firstName: "João", lastName: "Silva", email: "joao@store.test" },
  ]);
  const patch = { method: "PATCH", path: ONE, reply: () => ({ status: 204, body: null }) };

  it("assigns by name, ignoring accents and case", async () => {
    const { calls } = mockFetch([byNumber(), { path: "/v2/users", reply: () => team }, patch]);
    const res = await server.call("helpscout_assign_conversation", { conversation: "1234", assignee: "joao" });
    expect(calls.at(-1).body).toEqual({ op: "replace", path: "/assignTo", value: 6 });
    expect(res.data.summary).toBe("Assigned conversation #1234 to João Silva.");
  });

  it("assigns by email with the exact-match filter", async () => {
    const { calls } = mockFetch([
      byNumber(),
      { path: "/v2/users", reply: (ctx) => users(ctx.query.get("email") === "ana@store.test" ? [team._embedded.users[0]] : []) },
      patch,
    ]);
    await server.call("helpscout_assign_conversation", { conversation: "1234", assignee: "ana@store.test" });
    expect(calls[1].query.get("email")).toBe("ana@store.test");
    expect(calls.at(-1).body.value).toBe(4);
  });

  it("returns the candidates for an ambiguous name and writes nothing", async () => {
    const { calls } = mockFetch([byNumber(), { path: "/v2/users", reply: () => team }, patch]);
    const res = await server.call("helpscout_assign_conversation", { conversation: "1234", assignee: "Ana" });
    expect(res.error.code).toBe("PRECONDITION");
    expect(res.error.details.matches.map((m) => m.id)).toEqual([4, 5]);
    expect(writes(calls)).toEqual([]);
  });

  it("lists ambiguous teammates without their emails to a customer", async () => {
    const { calls } = mockFetch([byNumber(), { path: "/v2/users", reply: () => team }, patch]);
    const res = await server.call(
      "helpscout_assign_conversation",
      { conversation: "1234", assignee: "Ana" },
      verified({ email: "bear@acme.test" }),
    );
    expect(res.error.details.matches).toEqual([
      { id: 4, name: "Ana Lima" },
      { id: 5, name: "Ana Souza" },
    ]);
    expect(res.text).not.toContain("@store.test");
    expect(writes(calls)).toEqual([]);
  });

  it("refuses an unverified visitor, whatever email they give", async () => {
    const { calls } = mockFetch([byNumber(), patch]);
    const res = await server.call(
      "helpscout_assign_conversation",
      { conversation: "1234", assignee: "nobody", customer_email: "bear@acme.test" },
      NOBODY,
    );
    expect(res.error.code).toBe("PRECONDITION");
    expect(writes(calls)).toEqual([]);
  });

  it("unassigns", async () => {
    const { calls } = mockFetch([byNumber(), patch]);
    await server.call("helpscout_assign_conversation", { conversation: "1234", assignee: "nobody" });
    expect(calls.at(-1).body).toEqual({ op: "remove", path: "/assignTo" });
  });
});

describe("helpscout_tag_conversation", () => {
  it("sends the merged list, since Help Scout replaces all tags", async () => {
    const { calls } = mockFetch([
      byNumber(conversation({ tags: [{ tag: "refund" }, { tag: "urgent" }] })),
      { method: "PUT", path: `${ONE}/tags`, reply: () => ({ status: 204, body: null }) },
    ]);
    const res = await server.call("helpscout_tag_conversation", {
      conversation: "1234",
      add: [" VIP "],
      remove: ["urgent"],
    });
    expect(calls.at(-1).body).toEqual({ tags: ["refund", "vip"] });
    expect(res.data.summary).toBe("Conversation #1234 tags: refund, vip.");
  });

  it("refuses an unverified visitor, whatever email they give", async () => {
    const { calls } = mockFetch([byNumber()]);
    const res = await server.call(
      "helpscout_tag_conversation",
      { conversation: "1234", add: ["vip"], customer_email: "bear@acme.test" },
      NOBODY,
    );
    expect(res.error.code).toBe("PRECONDITION");
    expect(writes(calls)).toEqual([]);
  });

  it("asks for at least one tag", async () => {
    const res = await server.call("helpscout_tag_conversation", { conversation: "1234" });
    expect(res.error.code).toBe("BAD_INPUT");
  });
});

describe("helpscout_set_conversation_status", () => {
  it("maps synonyms and patches the status", async () => {
    const { calls } = mockFetch([
      byNumber(),
      { method: "PATCH", path: ONE, reply: () => ({ status: 204, body: null }) },
    ]);
    const res = await server.call("helpscout_set_conversation_status", {
      conversation: "1234",
      status: "Waiting",
    });
    expect(calls.at(-1).body).toEqual({ op: "replace", path: "/status", value: "pending" });
    expect(res.data.summary).toBe("Conversation #1234 is now pending (was active).");
  });

  it("refuses an unverified visitor, whatever email they give", async () => {
    const { calls } = mockFetch([byNumber()]);
    const res = await server.call(
      "helpscout_set_conversation_status",
      { conversation: "1234", status: "closed", customer_email: "bear@acme.test" },
      NOBODY,
    );
    expect(res.error.code).toBe("PRECONDITION");
    expect(writes(calls)).toEqual([]);
  });

  it("does nothing when the status is already right", async () => {
    const { calls } = mockFetch([byNumber()]);
    const res = await server.call("helpscout_set_conversation_status", { conversation: "1234", status: "open" });
    expect(res.data.summary).toBe("Conversation #1234 is already active.");
    expect(writes(calls)).toEqual([]);
  });

  it("maps a rate limit that does not clear to RATE_LIMITED", async () => {
    mockFetch([
      byNumber(),
      {
        method: "PATCH",
        path: ONE,
        reply: () => ({ status: 429, body: {}, headers: { "X-RateLimit-Retry-After": "0.01" } }),
      },
    ]);
    const res = await server.call("helpscout_set_conversation_status", { conversation: "1234", status: "closed" });
    expect(res.error).toMatchObject({ code: "RATE_LIMITED", retryable: true });
  });
});
