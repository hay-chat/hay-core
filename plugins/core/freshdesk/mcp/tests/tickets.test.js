import { createRequire } from "node:module";
import { describe, it, expect, beforeEach } from "vitest";

const require = createRequire(import.meta.url);
const {
  createFakeServer,
  mockFetch,
  asVerified,
  AS_STAFF,
  ANONYMOUS,
  TICKET,
} = require("./harness");
const { registerTicketTools } = require("../tools/tickets");

let server;
beforeEach(() => {
  server = createFakeServer();
  registerTicketTools(server);
});

const ticketRoute = (ticket = TICKET) => ({
  path: `/tickets/${ticket.id}`,
  reply: ({ query }) => {
    expect(query.get("include")).toBe("requester");
    return ticket;
  },
});

const GROUPS = [
  { id: 7, name: "Billing" },
  { id: 8, name: "Returns" },
  { id: 9, name: "Returns EU" },
];
const AGENTS = [
  { id: 11, contact: { name: "Maria Lima", email: "maria@acme.test" } },
  { id: 12, contact: { name: "Mario Rossi", email: "mario@acme.test" } },
];

describe("freshdesk_get_ticket", () => {
  it("returns the ticket and its latest public messages, leaving private notes out", async () => {
    mockFetch([
      ticketRoute(),
      {
        path: "/tickets/42/conversations",
        reply: () => [
          { id: 1, private: false, incoming: true, body_text: "Any news?", created_at: "t1" },
          { id: 2, private: true, incoming: false, body_text: "VIP, refund ok", created_at: "t2" },
          { id: 3, private: false, incoming: false, body: "<p>We are on it</p>", created_at: "t3" },
        ],
      },
    ]);
    const res = await server.call("freshdesk_get_ticket", { ticket_id: "#42" });
    expect(res.isError).toBe(false);
    expect(res.data.ticket).toMatchObject({ id: 42, status: "open", priority: "medium" });
    expect(res.data.latestPublicMessages).toEqual([
      { from: "customer", at: "t1", text: "Any news?" },
      { from: "team", at: "t3", text: "We are on it" },
    ]);
    expect(res.data.privateNotes).toBe(1);
    expect(res.text).not.toContain("VIP, refund ok");
    expect(res.data.summary).toMatch(/not assigned/);
  });

  it("asks for the requester's email when nobody is verified, and shows nothing", async () => {
    const { calls } = mockFetch([ticketRoute()]);
    const res = await server.call("freshdesk_get_ticket", { ticket_id: 42 }, ANONYMOUS);
    expect(res.error.code).toBe("PRECONDITION");
    expect(res.error.details.reason).toBe("IDENTITY_REQUIRED");
    expect(calls.map((c) => c.path)).toEqual(["/tickets/42"]);
  });

  it("opens it for an anonymous visitor who gives the requester's email", async () => {
    mockFetch([ticketRoute(), { path: "/tickets/42/conversations", reply: () => [] }]);
    const res = await server.call(
      "freshdesk_get_ticket",
      { ticket_id: 42, email: "ANA@example.com" },
      ANONYMOUS,
    );
    expect(res.isError).toBe(false);
  });

  it("refuses a verified customer who is not the requester", async () => {
    mockFetch([ticketRoute()]);
    const res = await server.call(
      "freshdesk_get_ticket",
      { ticket_id: 42 },
      asVerified("bruno@example.com"),
    );
    expect(res.error.code).toBe("PRECONDITION");
    expect(res.text).not.toContain("ana@example.com");
  });

  it("says the ticket does not exist on 404", async () => {
    mockFetch([]);
    const res = await server.call("freshdesk_get_ticket", { ticket_id: 999 }, AS_STAFF);
    expect(res.error.code).toBe("NOT_FOUND");
    expect(res.error.message).toMatch(/#999/);
  });

  it("refuses a ticket id without digits", async () => {
    const res = await server.call("freshdesk_get_ticket", { ticket_id: "abc" }, AS_STAFF);
    expect(res.error.code).toBe("BAD_INPUT");
  });
});

describe("freshdesk_create_ticket", () => {
  it("opens a chat ticket for the verified customer, tagged and routed", async () => {
    const { calls } = mockFetch([
      { path: "/groups", reply: () => GROUPS },
      {
        method: "POST",
        path: "/tickets",
        reply: ({ body }) => ({ id: 77, status: body.status, priority: body.priority }),
      },
    ]);
    const res = await server.call("freshdesk_create_ticket", {
      subject: "Refund for broken mug",
      summary: "Customer wants a refund <now>.",
      transcript: "Ana: my mug broke\nAgent: sorry!",
      priority: "alta",
      group: "billing",
      tags: "refund, VIP",
    });
    expect(res.isError).toBe(false);
    const post = calls.find((c) => c.method === "POST");
    expect(post.body).toMatchObject({
      subject: "Refund for broken mug",
      email: "ana@example.com",
      status: 2,
      priority: 3,
      source: 7,
      group_id: 7,
      tags: ["hay_chat_handoff", "refund", "VIP"],
    });
    expect(post.body.description).toContain("Customer wants a refund &lt;now&gt;.");
    expect(post.body.description).toContain("Ana: my mug broke<br>Agent: sorry!");
    expect(res.data).toMatchObject({ ticketId: 77, priority: "high" });
    expect(res.data.summary).toMatch(/#77/);
  });

  it("refuses to open a ticket for someone other than the verified customer", async () => {
    const { calls } = mockFetch([]);
    const res = await server.call("freshdesk_create_ticket", {
      subject: "x",
      summary: "y",
      email: "bruno@example.com",
    });
    expect(res.error.code).toBe("PRECONDITION");
    expect(calls).toHaveLength(0);
  });

  it("asks for a way to reach an anonymous customer", async () => {
    const { calls } = mockFetch([]);
    const res = await server.call(
      "freshdesk_create_ticket",
      { subject: "x", summary: "y" },
      ANONYMOUS,
    );
    expect(res.error.code).toBe("BAD_INPUT");
    expect(calls).toHaveLength(0);
  });

  it("needs a name with a phone-only requester", async () => {
    const res = await server.call(
      "freshdesk_create_ticket",
      { subject: "x", summary: "y", phone: "+351 912 345 678" },
      ANONYMOUS,
    );
    expect(res.error.message).toMatch(/name/);
  });

  it("returns the candidates for an ambiguous group and creates nothing", async () => {
    const { writes } = mockFetch([{ path: "/groups", reply: () => GROUPS }]);
    const res = await server.call(
      "freshdesk_create_ticket",
      { subject: "x", summary: "y", email: "lead@example.com", group: "return" },
      ANONYMOUS,
    );
    expect(res.error.code).toBe("BAD_INPUT");
    expect(res.error.details.matches.map((m) => m.id)).toEqual([8, 9]);
    expect(writes()).toHaveLength(0);
  });

  it("rejects an unknown priority before writing", async () => {
    const { writes } = mockFetch([]);
    const res = await server.call(
      "freshdesk_create_ticket",
      { subject: "x", summary: "y", priority: "whenever" },
      AS_STAFF,
    );
    expect(res.error.code).toBe("BAD_INPUT");
    expect(writes()).toHaveLength(0);
  });

  it("reports OUTCOME_UNKNOWN when Freshdesk fails mid-create", async () => {
    mockFetch([{ method: "POST", path: "/tickets", reply: () => ({ status: 500, body: {} }) }]);
    const res = await server.call("freshdesk_create_ticket", { subject: "x", summary: "y" });
    expect(res.error.code).toBe("OUTCOME_UNKNOWN");
  });
});

describe("freshdesk_add_note", () => {
  it("adds a private note to the customer's ticket", async () => {
    const { calls } = mockFetch([
      ticketRoute(),
      { method: "POST", path: "/tickets/42/notes", reply: () => ({ id: 900 }) },
    ]);
    const res = await server.call("freshdesk_add_note", {
      ticket_id: 42,
      note: "Customer confirmed\nthe address",
    });
    expect(calls[1].body).toEqual({ body: "Customer confirmed<br>the address", private: true });
    expect(res.data).toMatchObject({ added: true, noteId: 900 });
  });

  it("never writes on someone else's ticket", async () => {
    const { writes } = mockFetch([ticketRoute()]);
    const res = await server.call(
      "freshdesk_add_note",
      { ticket_id: 42, note: "x" },
      asVerified("bruno@example.com"),
    );
    expect(res.error.code).toBe("PRECONDITION");
    expect(writes()).toHaveLength(0);
  });
});

describe("freshdesk_reply_to_ticket", () => {
  it("posts a public reply", async () => {
    const { calls } = mockFetch([
      ticketRoute(),
      { method: "POST", path: "/tickets/42/reply", reply: () => ({ id: 901 }) },
    ]);
    const res = await server.call("freshdesk_reply_to_ticket", {
      ticket_id: 42,
      message: "Your refund is on its way.",
    });
    expect(calls[1].body).toEqual({ body: "Your refund is on its way." });
    expect(res.data.sent).toBe(true);
  });

  it("refuses an empty reply before loading the ticket", async () => {
    const { calls } = mockFetch([]);
    const res = await server.call("freshdesk_reply_to_ticket", { ticket_id: 42, message: " " });
    expect(res.error.code).toBe("BAD_INPUT");
    expect(calls).toHaveLength(0);
  });
});

describe("freshdesk_assign_ticket", () => {
  it("assigns to an agent by email and a group by name", async () => {
    const { calls } = mockFetch([
      ticketRoute(),
      {
        path: "/agents",
        reply: ({ query }) => (query.get("email") === "maria@acme.test" ? [AGENTS[0]] : []),
      },
      { path: "/groups", reply: () => GROUPS },
      { method: "PUT", path: "/tickets/42", reply: ({ body }) => ({ ...TICKET, ...body }) },
    ]);
    const res = await server.call(
      "freshdesk_assign_ticket",
      { ticket_id: 42, agent: "Maria@acme.test", group: "Billing" },
      AS_STAFF,
    );
    const put = calls.find((c) => c.method === "PUT");
    expect(put.body).toEqual({ responder_id: 11, group_id: 7 });
    expect(res.data.summary).toBe("Assigned ticket #42 to Maria Lima in the Billing group.");
  });

  it("returns the candidates for an ambiguous agent name and does not write", async () => {
    const { writes } = mockFetch([ticketRoute(), { path: "/agents", reply: () => AGENTS }]);
    const res = await server.call(
      "freshdesk_assign_ticket",
      { ticket_id: 42, agent: "mar" },
      AS_STAFF,
    );
    expect(res.error.code).toBe("BAD_INPUT");
    expect(res.error.details.matches.map((m) => m.id)).toEqual([11, 12]);
    expect(writes()).toHaveLength(0);
  });

  it("says when no group matches", async () => {
    const { writes } = mockFetch([ticketRoute(), { path: "/groups", reply: () => GROUPS }]);
    const res = await server.call(
      "freshdesk_assign_ticket",
      { ticket_id: 42, group: "Sales" },
      AS_STAFF,
    );
    expect(res.error.code).toBe("NOT_FOUND");
    expect(writes()).toHaveLength(0);
  });

  it("needs an agent or a group", async () => {
    const res = await server.call("freshdesk_assign_ticket", { ticket_id: 42 }, AS_STAFF);
    expect(res.error.code).toBe("BAD_INPUT");
  });
});

describe("freshdesk_update_ticket", () => {
  it("sets status and priority and merges tags with the ones on the ticket", async () => {
    const { calls } = mockFetch([
      ticketRoute({ ...TICKET, tags: ["damaged", "Urgent-Review"] }),
      { method: "PUT", path: "/tickets/42", reply: ({ body }) => ({ ...TICKET, ...body }) },
    ]);
    const res = await server.call("freshdesk_update_ticket", {
      ticket_id: 42,
      status: "resolvido",
      priority: "low",
      add_tags: ["refund", "damaged"],
      remove_tags: "urgent-review",
    });
    const put = calls.find((c) => c.method === "PUT");
    expect(put.body).toEqual({ status: 4, priority: 1, tags: ["damaged", "refund"] });
    expect(res.data).toMatchObject({ status: "resolved", priority: "low" });
    expect(res.data.summary).toMatch(/status resolved; priority low; tags damaged, refund/);
  });

  it("rejects an unknown status before touching the ticket", async () => {
    const { calls } = mockFetch([]);
    const res = await server.call("freshdesk_update_ticket", { ticket_id: 42, status: "maybe" });
    expect(res.error.code).toBe("BAD_INPUT");
    expect(res.error.message).toMatch(/open, pending, resolved, closed/);
    expect(calls).toHaveLength(0);
  });

  it("needs something to change", async () => {
    const res = await server.call("freshdesk_update_ticket", { ticket_id: 42 });
    expect(res.error.code).toBe("BAD_INPUT");
  });

  it("relays a Freshdesk validation error", async () => {
    mockFetch([
      ticketRoute(),
      {
        method: "PUT",
        path: "/tickets/42",
        reply: () => ({
          status: 400,
          body: {
            description: "Validation failed",
            errors: [{ field: "type", message: "It should be one of these values: 'Question'" }],
          },
        }),
      },
    ]);
    const res = await server.call("freshdesk_update_ticket", { ticket_id: 42, status: "closed" });
    expect(res.error.code).toBe("BAD_INPUT");
    expect(res.error.message).toMatch(/type: It should be one of/);
  });

  it("is rate limited like any other call", async () => {
    mockFetch([
      {
        path: "/tickets/42",
        reply: () => ({ status: 429, body: {}, headers: { "retry-after": "0" } }),
      },
    ]);
    const res = await server.call("freshdesk_update_ticket", { ticket_id: 42, status: "open" });
    expect(res.error.code).toBe("RATE_LIMITED");
  });
});
