/**
 * Every tool end to end against a stubbed Gorgias API: which requests it issues
 * (in order), what it returns, what it refuses, and that a refused write is
 * never sent.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch, verified, NOBODY } = require("./harness");
const { registerCustomerTools } = require("../tools/customers");
const { registerTicketTools, snoozeUntil, normalizeStatus } = require("../tools/tickets");
const { registerTeamTools } = require("../tools/team");
const { resetCurrentUser } = require("../lib/gorgias");
const { customer, message, ticket, user, team, page } = require("./fixtures");

let server;
beforeEach(() => {
  process.env.GORGIAS_SUBDOMAIN = "acme";
  process.env.GORGIAS_AUTHORIZATION = "Basic dGVzdA==";
  resetCurrentUser();
  server = createFakeServer();
  registerCustomerTools(server);
  registerTicketTools(server);
  registerTeamTools(server);
});

const error = (res) => JSON.parse(res.text);
const writes = (calls) => calls.filter((c) => c.method !== "GET");
const ME = { method: "GET", path: "/api/users/0", reply: () => user() };
const TICKET = { method: "GET", path: "/api/tickets/123", reply: () => ticket() };

describe("gorgias_find_customer", () => {
  it("returns the profile and recent tickets for an email", async () => {
    const { calls } = mockFetch([
      { path: "/api/customers", reply: () => page([customer()]) },
      {
        path: "/api/tickets",
        reply: () => page([ticket(), ticket({ id: 99, status: "closed", subject: "Old" })], "next"),
      },
    ]);
    const res = await server.call("gorgias_find_customer", { email: " Ana@Example.com " });

    expect(calls.map((c) => `${c.path}?${c.query}`)).toEqual([
      "/api/customers?email=ana%40example.com&limit=2",
      "/api/tickets?customer_id=3924&trashed=false&limit=5&order_by=updated_datetime%3Adesc",
    ]);
    expect(res.isError).toBe(false);
    expect(res.data.customer).toMatchObject({
      id: 3924,
      name: "Ana Souza",
      email: "ana@example.com",
      otherEmails: ["ana.work@example.com"],
      phones: ["+55 11 91234-5678"],
    });
    expect(res.data.recentTickets.map((t) => [t.id, t.status])).toEqual([
      [123, "open"],
      [99, "closed"],
    ]);
    expect(res.data.recentTickets[0].url).toBe("https://acme.gorgias.com/app/ticket/123");
    expect(res.data.hasMoreTickets).toBe(true);
    expect(res.data.summary).toBe(
      "Ana Souza is a Gorgias customer with 2 recent tickets, 1 still open (#123).",
    );
  });

  it("falls back to a secondary email channel", async () => {
    const { calls } = mockFetch([
      {
        path: "/api/customers",
        reply: ({ query }) => (query.get("email") ? page([]) : page([customer()])),
      },
      { path: "/api/tickets", reply: () => page([]) },
    ]);
    const res = await server.call("gorgias_find_customer", { email: "ana.work@example.com" });
    expect(calls[1].query.toString()).toBe(
      "channel_type=email&channel_address=ana.work%40example.com&limit=2",
    );
    expect(res.data.found).toBe(true);
    expect(res.data.summary).toMatch(/with no tickets\.$/);
  });

  it("says so when nobody uses the email", async () => {
    mockFetch([{ path: "/api/customers", reply: () => page([]) }]);
    const res = await server.call("gorgias_find_customer", { email: "nobody@example.com" });
    expect(res.data).toMatchObject({ found: false });
    expect(res.data.next).toMatch(/gorgias_create_ticket/);
  });

  it("shows the team's note on the customer to staff only", async () => {
    const routes = [
      {
        path: "/api/customers",
        reply: () => page([customer({ note: "Refund abuser, be firm." })]),
      },
      { path: "/api/tickets", reply: () => page([]) },
    ];
    mockFetch(routes);
    const staff = await server.call("gorgias_find_customer", { email: "ana@example.com" });
    expect(staff.data.customer.note).toBe("Refund abuser, be firm.");
    mockFetch(routes);
    const ana = await server.call(
      "gorgias_find_customer",
      { email: "ana@example.com" },
      verified({ email: "ana@example.com" }),
    );
    expect(ana.data.customer.note).toBeUndefined();
    expect(ana.text).not.toContain("Refund abuser");
  });

  it("looks up only the verified customer's own email", async () => {
    const { calls } = mockFetch([]);
    const res = await server.call(
      "gorgias_find_customer",
      { email: "someone.else@example.com" },
      verified({ email: "ana@example.com" }),
    );
    expect(res.isError).toBe(true);
    expect(error(res).code).toBe("PRECONDITION");
    expect(calls).toEqual([]);
  });

  it("refuses an unverified caller", async () => {
    const { calls } = mockFetch([]);
    const res = await server.call("gorgias_find_customer", { email: "ana@example.com" }, NOBODY);
    expect(error(res).code).toBe("PRECONDITION");
    expect(calls).toEqual([]);
  });

  it("rejects something that is not an email", async () => {
    mockFetch([]);
    const res = await server.call("gorgias_find_customer", { email: "ana" });
    expect(error(res).code).toBe("BAD_INPUT");
  });

  it("reports an expired connection as AUTH_FAILED", async () => {
    mockFetch([{ path: "/api/customers", reply: () => ({ status: 401, body: {} }) }]);
    const res = await server.call("gorgias_find_customer", { email: "ana@example.com" });
    expect(error(res)).toMatchObject({ code: "AUTH_FAILED", retryable: false });
  });
});

describe("gorgias_get_ticket", () => {
  it("shows staff the ticket with its messages and notes, oldest first", async () => {
    mockFetch([TICKET]);
    const res = await server.call("gorgias_get_ticket", { ticket_id: "#123" });
    expect(res.data.ticket).toMatchObject({
      id: 123,
      status: "open",
      customer: "Ana Souza",
      tags: ["damaged"],
    });
    expect(res.data.messages.map((m) => m.kind)).toEqual([
      "customer_message",
      "agent_reply",
      "internal_note",
    ]);
    expect(res.data.messages[0].text).toBe("Hello,\nmy mug arrived broken.");
    expect(res.data.summary).toBe('Ticket #123 "Broken mug" is open, not assigned yet.');
  });

  it("hides internal notes from the verified customer", async () => {
    mockFetch([TICKET]);
    const res = await server.call(
      "gorgias_get_ticket",
      { ticket_id: 123 },
      verified({ email: "ana@example.com" }),
    );
    expect(res.data.messages.map((m) => m.kind)).toEqual(["customer_message", "agent_reply"]);
  });

  it("matches the verified customer by a phone on their profile", async () => {
    const { calls } = mockFetch([TICKET, { path: "/api/customers/3924", reply: () => customer() }]);
    const res = await server.call(
      "gorgias_get_ticket",
      { ticket_id: 123 },
      verified({ phone: "11912345678" }),
    );
    expect(res.isError).toBe(false);
    expect(calls.map((c) => c.path)).toEqual(["/api/tickets/123", "/api/customers/3924"]);
  });

  it("refuses another customer's ticket", async () => {
    mockFetch([TICKET, { path: "/api/customers/3924", reply: () => customer() }]);
    const res = await server.call(
      "gorgias_get_ticket",
      { ticket_id: 123 },
      verified({ email: "eve@example.com" }),
    );
    expect(error(res).code).toBe("PRECONDITION");
    expect(res.text).not.toContain("ana@example.com");
  });

  it("reports a ticket that does not exist", async () => {
    mockFetch([]);
    const res = await server.call("gorgias_get_ticket", { ticket_id: "555" });
    expect(error(res).code).toBe("NOT_FOUND");
    expect(error(res).message).toMatch(/no Gorgias ticket #555/);
  });

  it("rejects something that is not a ticket number", async () => {
    mockFetch([]);
    const res = await server.call("gorgias_get_ticket", { ticket_id: "the blue one" });
    expect(error(res).code).toBe("BAD_INPUT");
  });

  it("shows a snoozed ticket as snoozed", async () => {
    const until = new Date(Date.now() + 86400000).toISOString();
    mockFetch([
      {
        path: "/api/tickets/123",
        reply: () => ticket({ status: "closed", snooze_datetime: until }),
      },
    ]);
    const res = await server.call("gorgias_get_ticket", { ticket_id: 123 });
    expect(res.data.ticket.status).toBe("snoozed");
    expect(res.data.summary).toContain(`snoozed until ${until}`);
  });
});

describe("gorgias_create_ticket", () => {
  const args = {
    customer_email: "ana@example.com",
    customer_name: "Ana",
    subject: "Refund for broken mug",
    summary: "Mug arrived broken, customer wants a refund.",
    transcript: "Ana: my mug is broken",
    priority: "urgent",
    team: "billing",
    tags: "refund, damaged",
  };

  it("resolves the team, then creates the ticket with an internal note from the API user", async () => {
    let posted;
    const { calls } = mockFetch([
      ME,
      { path: "/api/teams", reply: () => page([team(), team({ id: 12, name: "Shipping" })]) },
      {
        method: "POST",
        path: "/api/tickets",
        reply: ({ body }) => {
          posted = body;
          return { status: 201, body: { id: 777 } };
        },
      },
    ]);
    const res = await server.call("gorgias_create_ticket", args);

    expect(res.isError).toBe(false);
    expect(writes(calls).map((c) => c.path)).toEqual(["/api/tickets"]);
    expect(calls[calls.length - 1].path).toBe("/api/tickets");
    expect(posted).toMatchObject({
      subject: "Refund for broken mug",
      channel: "api",
      via: "api",
      from_agent: true,
      status: "open",
      priority: "critical",
      customer: { email: "ana@example.com", name: "Ana" },
      assignee_team: { id: 11 },
      tags: [{ name: "hay-handoff" }, { name: "refund" }, { name: "damaged" }],
    });
    expect(posted.messages).toHaveLength(1);
    expect(posted.messages[0]).toMatchObject({
      channel: "internal-note",
      via: "internal-note",
      from_agent: true,
      public: false,
      sender: { id: 7 },
    });
    expect(posted.messages[0].body_text).toContain("Mug arrived broken");
    expect(posted.messages[0].body_text).toContain("Ana: my mug is broken");
    expect(res.data).toMatchObject({
      ticketId: 777,
      url: "https://acme.gorgias.com/app/ticket/777",
    });
    expect(res.data.summary).toBe(
      "Created Gorgias ticket #777 for ana@example.com, assigned to team Billing. The team will reply by email.",
    );
  });

  it("tags and marks the ticket as unverified for an unverified caller", async () => {
    let posted;
    mockFetch([
      ME,
      {
        method: "POST",
        path: "/api/tickets",
        reply: ({ body }) => ((posted = body), { status: 201, body: { id: 1 } }),
      },
    ]);
    await server.call(
      "gorgias_create_ticket",
      { ...args, team: undefined, priority: undefined },
      NOBODY,
    );
    expect(posted.messages[0].body_text).toMatch(/^Identity not verified/);
    expect(posted.messages[0]).toMatchObject({ channel: "internal-note", public: false });
    expect(posted.tags.map((t) => t.name)).toEqual([
      "hay-handoff",
      "hay-identity-unverified",
      "refund",
      "damaged",
    ]);
    expect(posted.priority).toBeUndefined();
  });

  it("refuses to open a ticket for someone else's email for a verified customer", async () => {
    const { calls } = mockFetch([ME]);
    const res = await server.call(
      "gorgias_create_ticket",
      args,
      verified({ email: "eve@example.com" }),
    );
    expect(error(res).code).toBe("PRECONDITION");
    expect(writes(calls)).toEqual([]);
  });

  it("creates nothing when the team does not exist, and lists the teams", async () => {
    const { calls } = mockFetch([ME, { path: "/api/teams", reply: () => page([team()]) }]);
    const res = await server.call("gorgias_create_ticket", { ...args, team: "Returns" });
    expect(error(res).code).toBe("NOT_FOUND");
    expect(error(res).message).toContain("Known teams: Billing");
    expect(writes(calls)).toEqual([]);
  });

  it("asks which agent when the name is ambiguous", async () => {
    const { calls } = mockFetch([
      ME,
      {
        path: "/api/users",
        reply: () =>
          page([user(), user({ id: 8, name: "Maria Silva", email: "msilva@acme.test" })]),
      },
    ]);
    const res = await server.call("gorgias_create_ticket", {
      ...args,
      team: undefined,
      agent: "maria",
    });
    expect(error(res).code).toBe("BAD_INPUT");
    expect(error(res).details.matches).toEqual(["Maria Lopes", "Maria Silva"]);
    expect(writes(calls)).toEqual([]);
  });

  it("rejects an unknown priority and a missing email before calling Gorgias", async () => {
    const { calls } = mockFetch([]);
    expect(
      error(await server.call("gorgias_create_ticket", { ...args, priority: "asap" })).code,
    ).toBe("BAD_INPUT");
    expect(
      error(await server.call("gorgias_create_ticket", { ...args, customer_email: "ana" })).code,
    ).toBe("BAD_INPUT");
    expect(calls).toEqual([]);
  });

  it("does not retry a create that may have gone through", async () => {
    const { calls } = mockFetch([
      ME,
      { path: "/api/teams", reply: () => page([team()]) },
      { method: "POST", path: "/api/tickets", reply: () => ({ status: 503, body: {} }) },
    ]);
    const res = await server.call("gorgias_create_ticket", args);
    expect(error(res).code).toBe("OUTCOME_UNKNOWN");
    expect(error(res).message).toMatch(/Check gorgias_find_customer for ana@example.com/);
    expect(writes(calls)).toHaveLength(1);
  });
});

describe("gorgias_add_note", () => {
  it("posts an internal note as the API user", async () => {
    let posted;
    const { calls } = mockFetch([
      TICKET,
      ME,
      {
        method: "POST",
        path: "/api/tickets/123/messages",
        reply: ({ body }) => ((posted = body), { status: 201, body: { id: 1 } }),
      },
    ]);
    const res = await server.call("gorgias_add_note", {
      ticket_id: 123,
      note: "Customer sent the photo <ok>.",
    });
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "GET /api/tickets/123",
      "GET /api/users/0",
      "POST /api/tickets/123/messages",
    ]);
    expect(posted).toEqual({
      channel: "internal-note",
      via: "api",
      from_agent: true,
      public: false,
      sender: { id: 7 },
      body_text: "Customer sent the photo <ok>.",
      body_html: "Customer sent the photo &lt;ok&gt;.",
    });
    expect(res.data.summary).toBe("Added an internal note to ticket #123.");
  });

  it("lets an unverified customer note their own ticket when the email matches", async () => {
    mockFetch([
      TICKET,
      { path: "/api/customers/3924", reply: () => customer() },
      ME,
      {
        method: "POST",
        path: "/api/tickets/123/messages",
        reply: () => ({ status: 201, body: { id: 1 } }),
      },
    ]);
    const res = await server.call(
      "gorgias_add_note",
      { ticket_id: 123, note: "x", customer_email: "ANA.work@example.com" },
      NOBODY,
    );
    expect(res.isError).toBe(false);
  });

  it("refuses an unverified caller without the ticket's email, and writes nothing", async () => {
    const { calls } = mockFetch([TICKET, { path: "/api/customers/3924", reply: () => customer() }]);
    const res = await server.call("gorgias_add_note", { ticket_id: 123, note: "x" }, NOBODY);
    expect(error(res).code).toBe("PRECONDITION");
    expect(error(res).message).toMatch(/customer_email/);
    const wrong = await server.call(
      "gorgias_add_note",
      { ticket_id: 123, note: "x", customer_email: "eve@example.com" },
      NOBODY,
    );
    expect(error(wrong).code).toBe("PRECONDITION");
    expect(writes(calls)).toEqual([]);
  });

  it("rejects an empty note", async () => {
    const { calls } = mockFetch([]);
    const res = await server.call("gorgias_add_note", { ticket_id: 123, note: "  " });
    expect(error(res).code).toBe("BAD_INPUT");
    expect(calls).toEqual([]);
  });
});

describe("gorgias_reply_to_ticket", () => {
  it("replies on the channel and address the customer wrote to", async () => {
    let posted;
    mockFetch([
      TICKET,
      ME,
      {
        method: "POST",
        path: "/api/tickets/123/messages",
        reply: ({ body }) => ((posted = body), { status: 201, body: { id: 2 } }),
      },
    ]);
    const res = await server.call("gorgias_reply_to_ticket", {
      ticket_id: 123,
      message: "Hi Ana,\nyour refund is on its way.",
    });
    expect(posted).toEqual({
      channel: "email",
      via: "api",
      from_agent: true,
      sender: { id: 7 },
      receiver: { id: 3924 },
      integration_id: 28643,
      source: {
        type: "email",
        from: { name: "Acme Support", address: "support@acme.test" },
        to: [{ name: "Ana Souza", address: "ana@example.com" }],
      },
      subject: "Re: Broken mug",
      body_text: "Hi Ana,\nyour refund is on its way.",
      body_html: "Hi Ana,<br>your refund is on its way.",
    });
    expect(res.data.summary).toBe("Replied on ticket #123 by email.");
  });

  it("follows the customer's latest channel (chat)", async () => {
    let posted;
    const chat = message({
      id: 5,
      channel: "chat",
      integration_id: 99,
      source: { type: "chat", from: { address: "visitor-1" }, to: [{ address: "chat-widget" }] },
      created_datetime: "2026-12-01T09:00:00",
    });
    mockFetch([
      { path: "/api/tickets/123", reply: () => ticket({ messages: [message(), chat] }) },
      ME,
      {
        method: "POST",
        path: "/api/tickets/123/messages",
        reply: ({ body }) => ((posted = body), { status: 201, body: {} }),
      },
    ]);
    await server.call("gorgias_reply_to_ticket", { ticket_id: 123, message: "Hello" });
    expect(posted).toMatchObject({
      channel: "chat",
      integration_id: 99,
      source: { type: "chat", from: { address: "chat-widget" }, to: [{ address: "visitor-1" }] },
    });
    expect(posted.subject).toBeUndefined();
  });

  it("refuses an unverified caller even with the ticket's email, and sends nothing", async () => {
    const { calls } = mockFetch([
      TICKET,
      { path: "/api/customers/3924", reply: () => customer() },
      ME,
    ]);
    const res = await server.call(
      "gorgias_reply_to_ticket",
      { ticket_id: 123, message: "Hi", customer_email: "ana@example.com" },
      NOBODY,
    );
    expect(error(res).code).toBe("PRECONDITION");
    expect(writes(calls)).toEqual([]);
  });

  it("tells the agent to hand off when the channel gives no address to reply from", async () => {
    const sms = message({
      id: 6,
      channel: "sms",
      source: { type: "sms", from: { address: "+5511912345678" }, to: [] },
      created_datetime: "2026-12-01T09:00:00",
    });
    const { calls } = mockFetch([
      { path: "/api/tickets/123", reply: () => ticket({ messages: [message(), sms] }) },
      ME,
    ]);
    const res = await server.call("gorgias_reply_to_ticket", { ticket_id: 123, message: "Hi" });
    expect(error(res).code).toBe("PRECONDITION");
    expect(error(res).message).toMatch(/hand the conversation off/);
    expect(error(res).details).toMatchObject({ reason: "CHANNEL_NOT_REPLYABLE", channel: "sms" });
    expect(writes(calls)).toEqual([]);
  });

  it("refuses a ticket the customer never wrote on (e.g. a hand-off) and sends nothing", async () => {
    const handoff = ticket({
      channel: "api",
      messages: [
        message({ channel: "internal-note", public: false, from_agent: true, source: null }),
      ],
    });
    const { calls } = mockFetch([{ path: "/api/tickets/123", reply: () => handoff }, ME]);
    const res = await server.call("gorgias_reply_to_ticket", { ticket_id: 123, message: "Hi" });
    expect(error(res).code).toBe("PRECONDITION");
    expect(error(res).message).toMatch(/gorgias_add_note/);
    expect(writes(calls)).toEqual([]);
  });

  it("refuses to reply on another customer's ticket", async () => {
    const { calls } = mockFetch([TICKET, { path: "/api/customers/3924", reply: () => customer() }]);
    const res = await server.call(
      "gorgias_reply_to_ticket",
      { ticket_id: 123, message: "Hi" },
      verified({ email: "eve@example.com" }),
    );
    expect(error(res).code).toBe("PRECONDITION");
    expect(writes(calls)).toEqual([]);
  });

  it("maps a rate limit that does not clear to RATE_LIMITED", async () => {
    mockFetch([
      TICKET,
      ME,
      {
        method: "POST",
        path: "/api/tickets/123/messages",
        reply: () => ({ status: 429, body: {}, headers: { "retry-after": "0.01" } }),
      },
    ]);
    const res = await server.call("gorgias_reply_to_ticket", { ticket_id: 123, message: "Hi" });
    expect(error(res)).toMatchObject({ code: "RATE_LIMITED", retryable: true });
  });
});

describe("gorgias_assign_ticket", () => {
  it("assigns a team and an agent by name", async () => {
    let put;
    mockFetch([
      TICKET,
      { path: "/api/teams", reply: () => page([team()]) },
      {
        path: "/api/users",
        reply: ({ query }) => (expect(query.get("search")).toBe("maria@acme.test"), page([user()])),
      },
      { method: "PUT", path: "/api/tickets/123", reply: ({ body }) => ((put = body), ticket()) },
    ]);
    const res = await server.call("gorgias_assign_ticket", {
      ticket_id: 123,
      team: "Billing",
      agent: "maria@acme.test",
    });
    expect(put).toEqual({ assignee_team: { id: 11 }, assignee_user: { id: 7 } });
    expect(res.data.summary).toBe("Assigned ticket #123 to team Billing and Maria Lopes.");
  });

  it("unassigns", async () => {
    let put;
    mockFetch([
      TICKET,
      { method: "PUT", path: "/api/tickets/123", reply: ({ body }) => ((put = body), ticket()) },
    ]);
    const res = await server.call("gorgias_assign_ticket", { ticket_id: 123, unassign: true });
    expect(put).toEqual({ assignee_user: null, assignee_team: null });
    expect(res.data.summary).toBe("Ticket #123 is no longer assigned.");
  });

  it("refuses an unverified caller, whatever email they give", async () => {
    const { calls } = mockFetch([TICKET, { path: "/api/customers/3924", reply: () => customer() }]);
    const res = await server.call(
      "gorgias_assign_ticket",
      { ticket_id: 123, unassign: true, customer_email: "ana@example.com" },
      NOBODY,
    );
    expect(error(res).code).toBe("PRECONDITION");
    expect(writes(calls)).toEqual([]);
  });

  it("names an agent without a name neutrally, never by email", async () => {
    mockFetch([
      TICKET,
      {
        path: "/api/users",
        reply: () =>
          page([user({ name: "", firstname: "", lastname: "", email: "ops@acme.test" })]),
      },
      { method: "PUT", path: "/api/tickets/123", reply: () => ticket() },
    ]);
    const res = await server.call("gorgias_assign_ticket", {
      ticket_id: 123,
      agent: "ops@acme.test",
    });
    expect(res.data.summary).toBe("Assigned ticket #123 to an agent.");
    expect(res.text).not.toContain("ops@acme.test");
  });

  it("needs someone to assign", async () => {
    const { calls } = mockFetch([]);
    const res = await server.call("gorgias_assign_ticket", { ticket_id: 123 });
    expect(error(res).code).toBe("BAD_INPUT");
    expect(calls).toEqual([]);
  });

  it("skips deactivated agents", async () => {
    const { calls } = mockFetch([
      TICKET,
      { path: "/api/users", reply: () => page([user({ active: false })]) },
    ]);
    const res = await server.call("gorgias_assign_ticket", {
      ticket_id: 123,
      agent: "Maria Lopes",
    });
    expect(error(res).code).toBe("NOT_FOUND");
    expect(writes(calls)).toEqual([]);
  });
});

describe("gorgias_tag_ticket", () => {
  it("adds the tags by name, without duplicates", async () => {
    let posted;
    mockFetch([
      TICKET,
      {
        method: "POST",
        path: "/api/tickets/123/tags",
        reply: ({ body }) => ((posted = body), { status: 204, body: null }),
      },
    ]);
    const res = await server.call("gorgias_tag_ticket", {
      ticket_id: 123,
      tags: "refund, VIP, vip",
    });
    expect(posted).toEqual({ names: ["refund", "VIP"] });
    expect(res.data.summary).toBe("Tagged ticket #123: refund, VIP.");
  });

  it("refuses an unverified caller, whatever email they give", async () => {
    const { calls } = mockFetch([TICKET, { path: "/api/customers/3924", reply: () => customer() }]);
    const res = await server.call(
      "gorgias_tag_ticket",
      { ticket_id: 123, tags: "vip", customer_email: "ana@example.com" },
      NOBODY,
    );
    expect(error(res).code).toBe("PRECONDITION");
    expect(writes(calls)).toEqual([]);
  });

  it("rejects an empty tag list", async () => {
    const { calls } = mockFetch([]);
    const res = await server.call("gorgias_tag_ticket", { ticket_id: 123, tags: [" "] });
    expect(error(res).code).toBe("BAD_INPUT");
    expect(calls).toEqual([]);
  });
});

describe("gorgias_set_ticket_status", () => {
  it("refuses an unverified caller, whatever email they give", async () => {
    const { calls } = mockFetch([TICKET, { path: "/api/customers/3924", reply: () => customer() }]);
    const res = await server.call(
      "gorgias_set_ticket_status",
      { ticket_id: 123, status: "closed", customer_email: "ana@example.com" },
      NOBODY,
    );
    expect(error(res).code).toBe("PRECONDITION");
    expect(writes(calls)).toEqual([]);
  });

  it("closes a resolved ticket", async () => {
    let put;
    mockFetch([
      TICKET,
      { method: "PUT", path: "/api/tickets/123", reply: ({ body }) => ((put = body), ticket()) },
    ]);
    const res = await server.call("gorgias_set_ticket_status", {
      ticket_id: 123,
      status: "Resolved",
    });
    expect(put).toEqual({ status: "closed", snooze_datetime: null });
    expect(res.data.summary).toBe("Ticket #123 is now closed.");
  });

  it("snoozes until a date", async () => {
    let put;
    const day = new Date(Date.now() + 3 * 86400000).toISOString().slice(0, 10);
    mockFetch([
      TICKET,
      { method: "PUT", path: "/api/tickets/123", reply: ({ body }) => ((put = body), ticket()) },
    ]);
    const res = await server.call("gorgias_set_ticket_status", {
      ticket_id: 123,
      status: "pending",
      snooze_until: day,
    });
    expect(put).toEqual({ status: "closed", snooze_datetime: `${day}T09:00:00.000Z` });
    expect(res.data.summary).toContain("(UTC); it reopens then.");
  });

  it("refuses a snooze in the past before touching the ticket", async () => {
    const { calls } = mockFetch([]);
    const res = await server.call("gorgias_set_ticket_status", {
      ticket_id: 123,
      status: "snoozed",
      snooze_until: "2020-01-01",
    });
    expect(error(res).code).toBe("BAD_INPUT");
    expect(calls).toEqual([]);
  });

  it("reports a write that may have gone through", async () => {
    mockFetch([
      TICKET,
      { method: "PUT", path: "/api/tickets/123", reply: () => ({ status: 500, body: {} }) },
    ]);
    const res = await server.call("gorgias_set_ticket_status", { ticket_id: 123, status: "open" });
    expect(error(res).code).toBe("OUTCOME_UNKNOWN");
    expect(error(res).message).toMatch(/gorgias_get_ticket/);
  });
});

describe("gorgias_list_teams_and_agents", () => {
  it("lists teams with members and active agents, without staff emails", async () => {
    mockFetch([
      { path: "/api/teams", reply: () => page([team()]) },
      {
        path: "/api/users",
        reply: () => page([user(), user({ id: 9, name: "Old", active: false })]),
      },
    ]);
    const res = await server.call("gorgias_list_teams_and_agents", {});
    expect(res.data.teams).toEqual([
      { name: "Billing", description: "Refunds and invoices", members: ["Maria Lopes"] },
    ]);
    expect(res.data.agents).toEqual([{ name: "Maria Lopes", role: "agent" }]);
    expect(res.text).not.toContain("maria@acme.test");
    expect(res.data.summary).toBe("1 team and 1 active agent.");
  });
});

describe("input helpers", () => {
  it("understands status synonyms", () => {
    expect(normalizeStatus("reopen")).toBe("open");
    expect(normalizeStatus("Done")).toBe("closed");
    expect(normalizeStatus("on hold")).toBe("snoozed");
    expect(() => normalizeStatus("deleted")).toThrow(/Unknown status/);
  });

  it("reads snooze ends as dates, offsets or days", () => {
    const now = Date.parse("2026-12-07T12:00:00Z");
    expect(snoozeUntil({ snooze_days: 2 }, now).iso).toBe("2026-12-09T12:00:00.000Z");
    expect(snoozeUntil({ snooze_until: "2026-12-10T08:00:00+01:00" }, now)).toEqual({
      iso: "2026-12-10T07:00:00.000Z",
      assumedUtc: false,
    });
    expect(() => snoozeUntil({ snooze_days: 400 }, now)).toThrow(/at most 365/);
    expect(() => snoozeUntil({}, now)).toThrow(/until when/);
  });
});
