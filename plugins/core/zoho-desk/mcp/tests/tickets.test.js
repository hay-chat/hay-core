/**
 * The ticket tools against a stubbed Zoho Desk: which requests they issue,
 * what they return, and what they refuse (and that a refused write never runs).
 */
import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch, verified, NOBODY } = require("./harness");
const { registerTicketTools } = require("../tools/tickets");
const { timing } = require("../lib/client");
const { resetTicketCaps } = require("../lib/ticket-cap");

const TICKET_ID = "1892000000042034";
const CONTACT_ID = "1892000000042032";
const DEPT_ID = "1892000000006907";

const contact = {
  id: CONTACT_ID,
  firstName: "Ana",
  lastName: "Lima",
  email: "ana@acme.com",
  phone: "+55 11 98765-4321",
  mobile: null,
  account: { accountName: "Acme Ltd", id: "1" },
};

const ticket = {
  id: TICKET_ID,
  ticketNumber: "101",
  subject: "Order arrived broken",
  status: "Open",
  statusType: "Open",
  priority: "Medium",
  departmentId: DEPT_ID,
  department: { id: DEPT_ID, name: "Support" },
  assigneeId: "77",
  assignee: { firstName: "Maria", lastName: "Silva", email: "maria@shop.com" },
  email: "ana@acme.com",
  phone: null,
  contact: { id: CONTACT_ID, email: "ana@acme.com", phone: "+55 11 98765-4321", mobile: null },
  description: "<div>My mug arrived <b>broken</b>.</div>",
  createdTime: "2026-11-30T10:00:00.000Z",
  modifiedTime: "2026-12-01T09:00:00.000Z",
};

const threads = [
  { id: "t4", visibility: "public", direction: "out", status: "DRAFT", summary: "draft" },
  { id: "t3", visibility: "private", direction: "out", status: "SUCCESS", summary: "internal" },
  { id: "t2", visibility: "public", direction: "out", status: "SUCCESS", summary: "We are on it", createdTime: "2026-12-01T09:00:00.000Z" },
  { id: "t1", visibility: "public", direction: "in", status: "SUCCESS", summary: "Broken mug", createdTime: "2026-11-30T10:00:00.000Z" },
];

const departments = [
  { id: "10", name: "Sales", isDefault: false, isEnabled: true },
  { id: DEPT_ID, name: "Support", isDefault: true, isEnabled: true },
  { id: "12", name: "Support Brazil", isDefault: false, isEnabled: true },
];

function routes(overrides = []) {
  return [
    ...overrides,
    {
      path: "/api/v1/contacts/search",
      reply: ({ query }) => {
        if (query.get("email") === "ana@acme.com") return { data: [contact] };
        if (query.get("phone") === "+55 11 98765-4321") return { data: [contact] };
        return { status: 204, body: null };
      },
    },
    {
      path: "/api/v1/tickets/search",
      reply: ({ query }) => {
        if (query.get("contactId") === CONTACT_ID) return { data: [ticket], count: 1 };
        if (query.get("ticketNumber") === "101") return { data: [ticket], count: 1 };
        return { status: 204, body: null };
      },
    },
    { path: `/api/v1/tickets/${TICKET_ID}`, reply: () => ticket },
    { path: `/api/v1/tickets/${TICKET_ID}/threads`, reply: () => ({ data: threads }) },
    {
      path: /^\/api\/v1\/tickets\/\d+\/threads\/t\d$/,
      reply: ({ path }) => {
        const id = path.split("/").pop();
        return { id, plainText: `full text of ${id}`, content: `<p>${id}</p>` };
      },
    },
    { path: "/api/v1/departments", reply: () => ({ data: departments }) },
    {
      path: "/api/v1/supportEmailAddress",
      reply: () => ({ data: [{ id: "s1", address: "support@shop.com", departmentId: DEPT_ID }] }),
    },
    {
      method: "POST",
      path: "/api/v1/tickets",
      reply: ({ body }) => ({ id: "555", ticketNumber: "102", status: "Open", ...body }),
    },
    { method: "POST", path: `/api/v1/tickets/${TICKET_ID}/sendReply`, reply: () => ({ id: "th9" }) },
    { method: "POST", path: /^\/api\/v1\/tickets\/\d+\/comments$/, reply: () => ({ id: "c9" }) },
    {
      method: "PATCH",
      path: `/api/v1/tickets/${TICKET_ID}`,
      reply: ({ body }) => ({ ...ticket, ...body }),
    },
  ];
}

const ANA = verified({ email: "ana@acme.com" });
const OTHER = verified({ email: "bruno@example.com" });

let server;
beforeEach(() => {
  process.env.ZOHO_DESK_URL = "https://desk.zoho.com";
  process.env.ZOHO_DESK_ACCESS_TOKEN = "tok";
  delete process.env.ZOHO_DESK_DEFAULT_DEPARTMENT;
  timing.backoffMs = 0;
  resetTicketCaps();
  server = createFakeServer();
  registerTicketTools(server);
});

const error = (res) => JSON.parse(res.text);
const writes = (calls) => calls.filter((c) => c.method !== "GET");

describe("zoho_desk_find_tickets", () => {
  it("returns the contact and their latest tickets for staff", async () => {
    const { calls } = mockFetch(routes());
    const res = await server.call("zoho_desk_find_tickets", { email: " Ana@Acme.com " });
    expect(res.isError).toBe(false);
    expect(calls[0].query.get("email")).toBe("ana@acme.com");
    const search = calls.find((c) => c.path === "/api/v1/tickets/search");
    expect(search.query.get("contactId")).toBe(CONTACT_ID);
    expect(search.query.get("sortBy")).toBe("-modifiedTime");
    expect(res.data.contact).toMatchObject({ name: "Ana Lima", email: "ana@acme.com", account: "Acme Ltd" });
    expect(res.data.tickets).toEqual([
      {
        id: TICKET_ID,
        number: "101",
        subject: "Order arrived broken",
        status: "Open",
        priority: "Medium",
        createdAt: "2026-11-30T10:00:00.000Z",
        updatedAt: "2026-12-01T09:00:00.000Z",
      },
    ]);
    expect(res.data.summary).toContain("#101");
  });

  it("looks the verified customer up by their own email, and by phone when given", async () => {
    mockFetch(routes());
    const own = await server.call("zoho_desk_find_tickets", {}, ANA);
    expect(own.data.contact.id).toBe(CONTACT_ID);

    const { calls } = mockFetch(routes());
    const byPhone = await server.call(
      "zoho_desk_find_tickets",
      { phone: "+55 11 98765-4321" },
      verified({ phone: "+55 11 98765-4321" }),
    );
    expect(byPhone.data.found).toBe(true);
    expect(calls.map((c) => c.query.get("phone") ?? c.query.get("mobile")).slice(0, 2)).toEqual([
      "+55 11 98765-4321",
      "+55 11 98765-4321",
    ]);
  });

  it("refuses someone else's email and an unverified caller without calling Zoho", async () => {
    const { calls } = mockFetch(routes());
    const other = await server.call("zoho_desk_find_tickets", { email: "ana@acme.com" }, OTHER);
    expect(other.isError).toBe(true);
    expect(error(other).code).toBe("PRECONDITION");
    const nobody = await server.call("zoho_desk_find_tickets", { email: "ana@acme.com" }, NOBODY);
    expect(error(nobody).code).toBe("PRECONDITION");
    expect(calls).toEqual([]);
  });

  it("does not list other contacts sharing the verified customer's phone", async () => {
    const other = { ...contact, id: "9", firstName: "Bruno", email: "bruno@example.com" };
    mockFetch(
      routes([
        {
          path: "/api/v1/contacts/search",
          reply: ({ query }) => (query.get("email") ? { status: 204, body: null } : { data: [contact, other] }),
        },
      ]),
    );
    const res = await server.call(
      "zoho_desk_find_tickets",
      {},
      verified({ email: "nobody@acme.com", phone: "+55 11 98765-4321" }),
    );
    expect(res.isError).toBe(false);
    expect(res.data.multiple).toBe(true);
    expect(res.data.contacts).toBeUndefined();
    expect(res.text).not.toMatch(/bruno|Bruno/);
  });

  it("says found=false when nobody matches", async () => {
    mockFetch(routes());
    const res = await server.call("zoho_desk_find_tickets", { email: "nobody@acme.com" });
    expect(res.data.found).toBe(false);
    expect(res.data.message).toMatch(/zoho_desk_create_ticket/);
  });

  it("maps a rejected token and a rate limit", async () => {
    mockFetch([
      { path: "/api/v1/contacts/search", reply: () => ({ status: 401, body: { errorCode: "INVALID_OAUTH" } }) },
    ]);
    const auth = await server.call("zoho_desk_find_tickets", { email: "ana@acme.com" });
    expect(error(auth).code).toBe("AUTH_FAILED");

    const { calls } = mockFetch([
      {
        path: "/api/v1/contacts/search",
        reply: () => ({ status: 429, body: { errorCode: "THRESHOLD_EXCEEDED" } }),
      },
    ]);
    const limited = await server.call("zoho_desk_find_tickets", { email: "ana@acme.com" });
    expect(error(limited).code).toBe("RATE_LIMITED");
    expect(calls.length).toBe(4);
  });
});

describe("zoho_desk_get_ticket", () => {
  it("opens a ticket by number with its latest public messages, oldest first", async () => {
    const { calls } = mockFetch(routes());
    const res = await server.call("zoho_desk_get_ticket", { ticket: "#101" }, ANA);
    expect(res.isError).toBe(false);
    expect(calls[0].query.get("ticketNumber")).toBe("101");
    expect(calls[1].path).toBe(`/api/v1/tickets/${TICKET_ID}`);
    expect(calls[1].query.get("include")).toBe("contacts,departments,assignee");
    expect(res.data.ticket).toMatchObject({
      number: "101",
      status: "Open",
      department: "Support",
      assigned: true,
      assignee: "Maria Silva",
      description: "My mug arrived broken.",
    });
    expect(res.data.latestPublicMessages).toEqual([
      { from: "customer", at: "2026-11-30T10:00:00.000Z", text: "full text of t1" },
      { from: "team", at: "2026-12-01T09:00:00.000Z", text: "full text of t2" },
    ]);
    expect(res.data.privateThreads).toBe(1);
    const fetchedThreads = calls.filter((c) => /threads\/t\d$/.test(c.path)).map((c) => c.path.split("/").pop());
    expect(fetchedThreads.sort()).toEqual(["t1", "t2"]);
    expect(writes(calls)).toEqual([]);
  });

  it("accepts a record id", async () => {
    const { calls } = mockFetch(routes());
    const res = await server.call("zoho_desk_get_ticket", { ticket: TICKET_ID });
    expect(res.isError).toBe(false);
    expect(calls[0].path).toBe(`/api/v1/tickets/${TICKET_ID}`);
  });

  it("refuses a ticket that is not the verified customer's, before reading its thread", async () => {
    const { calls } = mockFetch(routes());
    const res = await server.call("zoho_desk_get_ticket", { ticket: "101" }, OTHER);
    expect(error(res).code).toBe("PRECONDITION");
    expect(res.text).not.toContain("ana@acme.com");
    expect(calls.some((c) => c.path.includes("/threads"))).toBe(false);
  });

  it("refuses an unverified caller without calling Zoho", async () => {
    const { calls } = mockFetch(routes());
    const res = await server.call("zoho_desk_get_ticket", { ticket: "101" }, NOBODY);
    expect(error(res).code).toBe("PRECONDITION");
    expect(calls).toEqual([]);
  });

  it("says NOT_FOUND for an unknown number", async () => {
    mockFetch(routes());
    const res = await server.call("zoho_desk_get_ticket", { ticket: "999" });
    expect(error(res).code).toBe("NOT_FOUND");
    expect(error(res).message).toMatch(/zoho_desk_find_tickets/);
  });
});

describe("zoho_desk_create_ticket", () => {
  it("opens a chat ticket in the named department with a new contact", async () => {
    const { calls } = mockFetch(routes());
    const res = await server.call("zoho_desk_create_ticket", {
      subject: "Refund for broken mug",
      summary: "Wants a refund for order #1001.",
      transcript: "Ana: my mug broke",
      email: "Ana@Acme.com",
      name: "Ana Maria Lima",
      priority: "urgent",
      department: "support brazil",
    });
    expect(res.isError).toBe(false);
    const [post, comment] = writes(calls);
    expect(post.path).toBe("/api/v1/tickets");
    expect(post.body).toEqual({
      subject: "Refund for broken mug",
      departmentId: "12",
      description: "Hay.chat opened this request from a chat conversation. Our team will reply here.",
      channel: "Chat",
      contact: { firstName: "Ana Maria", lastName: "Lima", email: "ana@acme.com" },
      email: "ana@acme.com",
      priority: "High",
    });
    // What the agent wrote is for the team only: a private comment, never the customer's message.
    expect(comment.path).toBe("/api/v1/tickets/555/comments");
    expect(comment.body).toEqual({
      content: "Wants a refund for order #1001.\n\nConversation:\nAna: my mug broke",
      isPublic: false,
      contentType: "plainText",
    });
    expect(res.data).toMatchObject({
      created: true,
      ticketNumber: "102",
      department: "Support Brazil",
      identityVerified: true,
      commentAdded: true,
    });
    expect(res.data.summary).toContain("#102");
  });

  it("uses the configured department, else the portal's default", async () => {
    process.env.ZOHO_DESK_DEFAULT_DEPARTMENT = "Sales";
    let mock = mockFetch(routes());
    await server.call("zoho_desk_create_ticket", { subject: "Hi", summary: "Q", email: "x@y.com" });
    expect(writes(mock.calls)[0].body.departmentId).toBe("10");

    delete process.env.ZOHO_DESK_DEFAULT_DEPARTMENT;
    mock = mockFetch(routes());
    await server.call("zoho_desk_create_ticket", { subject: "Hi", summary: "Q", email: "x@y.com" });
    expect(writes(mock.calls)[0].body.departmentId).toBe(DEPT_ID);
    expect(writes(mock.calls)[0].body.contact).toEqual({ lastName: "x", email: "x@y.com" });
  });

  it("returns the candidates for an ambiguous department and creates nothing", async () => {
    const { calls } = mockFetch(routes());
    const res = await server.call("zoho_desk_create_ticket", {
      subject: "Hi",
      summary: "Q",
      email: "x@y.com",
      department: "supp",
    });
    expect(error(res).code).toBe("BAD_INPUT");
    expect(error(res).details.departments).toEqual(["Support", "Support Brazil"]);
    expect(writes(calls)).toEqual([]);
  });

  it("opens a verified customer's ticket only as themselves", async () => {
    const { calls } = mockFetch(routes());
    const other = await server.call(
      "zoho_desk_create_ticket",
      { subject: "Hi", summary: "Q", email: "someone@else.com" },
      ANA,
    );
    expect(error(other).code).toBe("PRECONDITION");
    expect(writes(calls)).toEqual([]);

    const own = await server.call("zoho_desk_create_ticket", { subject: "Hi", summary: "Q" }, ANA);
    expect(own.isError).toBe(false);
    expect(writes(calls)[0].body.email).toBe("ana@acme.com");
  });

  it("asks for a name with a phone only, and for a way to reach the customer", async () => {
    const { calls } = mockFetch(routes());
    const noName = await server.call("zoho_desk_create_ticket", {
      subject: "Hi",
      summary: "Q",
      phone: "+351 912 345 678",
    });
    expect(error(noName).code).toBe("BAD_INPUT");
    const noContact = await server.call("zoho_desk_create_ticket", { subject: "Hi", summary: "Q" });
    expect(error(noContact).message).toMatch(/email/);
    expect(calls).toEqual([]);
  });

  it("marks a ticket for an unverified caller and puts nothing in the email owner's name", async () => {
    const { calls } = mockFetch(routes());
    const res = await server.call(
      "zoho_desk_create_ticket",
      { subject: "Refund", summary: "Says the order never came.", transcript: "Visitor: refund me", email: "ana@acme.com" },
      NOBODY,
    );
    expect(res.isError).toBe(false);
    const [post, comment] = writes(calls);
    expect(post.body.description).not.toMatch(/order never came|refund me/);
    expect(comment.body.isPublic).toBe(false);
    expect(comment.body.content).toMatch(/^Identity not verified/);
    expect(comment.body.content).toContain("Visitor: refund me");
    expect(res.data.identityVerified).toBe(false);
  });

  it("reports the ticket when the comment fails, without opening a second one", async () => {
    const { calls } = mockFetch(
      routes([{ method: "POST", path: "/api/v1/tickets/555/comments", reply: () => ({ status: 500, body: {} }) }]),
    );
    const res = await server.call("zoho_desk_create_ticket", { subject: "Hi", summary: "Q", email: "x@y.com" });
    expect(res.isError).toBe(false);
    expect(res.data).toMatchObject({ created: true, ticketNumber: "102", commentAdded: false });
    expect(res.data.summary).toMatch(/zoho_desk_add_comment/);
    expect(writes(calls).filter((c) => c.path === "/api/v1/tickets")).toHaveLength(1);
  });

  it("reports a refused ticket with the invalid field", async () => {
    mockFetch(
      routes([
        {
          method: "POST",
          path: "/api/v1/tickets",
          reply: () => ({
            status: 422,
            body: { errorCode: "INVALID_DATA", message: "Invalid", errors: [{ fieldName: "/priority", errorType: "invalid" }] },
          }),
        },
      ]),
    );
    const res = await server.call("zoho_desk_create_ticket", { subject: "Hi", summary: "Q", email: "x@y.com" });
    expect(error(res).code).toBe("BAD_INPUT");
    expect(error(res).message).toContain("/priority");
  });
});

describe("zoho_desk_add_reply", () => {
  it("emails a reply from the department's support address", async () => {
    const { calls } = mockFetch(routes());
    const res = await server.call("zoho_desk_add_reply", { ticket: 101, message: "It ships today." }, ANA);
    expect(res.isError).toBe(false);
    const support = calls.find((c) => c.path === "/api/v1/supportEmailAddress");
    expect(support.query.get("departmentId")).toBe(DEPT_ID);
    expect(writes(calls)).toHaveLength(1);
    expect(writes(calls)[0].body).toEqual({
      channel: "EMAIL",
      to: "ana@acme.com",
      fromEmailAddress: "support@shop.com",
      contentType: "plainText",
      content: "It ships today.",
    });
    expect(res.data.summary).toContain("#101");
  });

  it("does not reply when the department has no support address", async () => {
    const { calls } = mockFetch(
      routes([{ path: "/api/v1/supportEmailAddress", reply: () => ({ status: 204, body: null }) }]),
    );
    const res = await server.call("zoho_desk_add_reply", { ticket: "101", message: "Hi" });
    expect(error(res).code).toBe("PRECONDITION");
    expect(error(res).message).toMatch(/zoho_desk_add_comment/);
    expect(writes(calls)).toEqual([]);
  });

  it("does not reply on someone else's ticket", async () => {
    const { calls } = mockFetch(routes());
    const res = await server.call("zoho_desk_add_reply", { ticket: "101", message: "Hi" }, OTHER);
    expect(error(res).code).toBe("PRECONDITION");
    expect(writes(calls)).toEqual([]);
  });

  it("never resends a reply after a 5xx", async () => {
    const { calls } = mockFetch(
      routes([
        {
          method: "POST",
          path: `/api/v1/tickets/${TICKET_ID}/sendReply`,
          reply: () => ({ status: 503, body: { errorCode: "INTERNAL_SERVER_ERROR" } }),
        },
      ]),
    );
    const res = await server.call("zoho_desk_add_reply", { ticket: "101", message: "Hi" });
    expect(error(res).code).toBe("OUTCOME_UNKNOWN");
    expect(writes(calls)).toHaveLength(1);
  });
});

describe("zoho_desk_add_comment", () => {
  it("adds a private plain-text comment", async () => {
    const { calls } = mockFetch(routes());
    const res = await server.call("zoho_desk_add_comment", { ticket: "101", comment: "Address confirmed" }, ANA);
    expect(res.isError).toBe(false);
    expect(writes(calls)[0].path).toBe(`/api/v1/tickets/${TICKET_ID}/comments`);
    expect(writes(calls)[0].body).toEqual({
      content: "Address confirmed",
      isPublic: false,
      contentType: "plainText",
    });
    expect(res.data.commentId).toBe("c9");
  });

  it("refuses an empty comment and someone else's ticket without writing", async () => {
    const { calls } = mockFetch(routes());
    const empty = await server.call("zoho_desk_add_comment", { ticket: "101", comment: "  " });
    expect(error(empty).code).toBe("BAD_INPUT");
    const other = await server.call("zoho_desk_add_comment", { ticket: "101", comment: "x" }, OTHER);
    expect(error(other).code).toBe("PRECONDITION");
    expect(writes(calls)).toEqual([]);
  });
});

describe("zoho_desk_update_ticket", () => {
  it("maps words onto Zoho Desk's status and priority", async () => {
    const { calls } = mockFetch(routes());
    const res = await server.call(
      "zoho_desk_update_ticket",
      { ticket: "101", status: "resolvido", priority: "urgent" },
      ANA,
    );
    expect(res.isError).toBe(false);
    expect(writes(calls)[0].method).toBe("PATCH");
    expect(writes(calls)[0].body).toEqual({ status: "Closed", priority: "High" });
    expect(res.data).toMatchObject({ updated: true, status: "Closed", priority: "High" });
  });

  it("skips the write when nothing changes", async () => {
    const { calls } = mockFetch(routes());
    const res = await server.call("zoho_desk_update_ticket", { ticket: "101", status: "open" });
    expect(res.data.updated).toBe(false);
    expect(writes(calls)).toEqual([]);
  });

  it("refuses an unknown status before calling Zoho", async () => {
    const { calls } = mockFetch(routes());
    const res = await server.call("zoho_desk_update_ticket", { ticket: "101", status: "banana" });
    expect(error(res).code).toBe("BAD_INPUT");
    expect(error(res).message).toContain("On Hold");
    expect(calls).toEqual([]);
  });

  it("does not change someone else's ticket", async () => {
    const { calls } = mockFetch(routes());
    const res = await server.call("zoho_desk_update_ticket", { ticket: "101", status: "closed" }, OTHER);
    expect(error(res).code).toBe("PRECONDITION");
    expect(writes(calls)).toEqual([]);
  });
});

describe("zoho_desk_create_ticket hourly limit", () => {
  const create = (args, customer) =>
    server.call("zoho_desk_create_ticket", { subject: "Hi", summary: "Q", ...args }, customer);
  const ticketPosts = (calls) => writes(calls).filter((c) => c.path === "/api/v1/tickets");

  it("opens at most 3 tickets per email or phone", async () => {
    const { calls } = mockFetch(routes());
    for (let i = 0; i < 3; i++) {
      expect((await create({ email: "x@y.com" }, NOBODY)).isError).toBe(false);
      const byPhone = await create({ phone: "+55 11 91111-2222", name: "Bo Li" }, NOBODY);
      expect(byPhone.isError).toBe(false);
    }
    for (const args of [{ email: " X@Y.com " }, { phone: "+5511911112222", name: "Bo Li" }]) {
      const res = await create(args, NOBODY);
      expect(error(res)).toMatchObject({
        code: "PRECONDITION",
        details: { reason: "TICKET_LIMIT" },
      });
    }
    expect(ticketPosts(calls)).toHaveLength(6);
  });

  it("opens at most 30 tickets for unverified callers, without blocking a verified one", async () => {
    const { calls } = mockFetch(routes());
    for (let i = 0; i < 30; i++) await create({ email: `u${i}@y.com` }, NOBODY);
    const res = await create({ email: "u30@y.com" }, NOBODY);
    expect(error(res).details.reason).toBe("TICKET_LIMIT");
    expect((await create({}, ANA)).isError).toBe(false);
    expect(ticketPosts(calls)).toHaveLength(31);
  });

  it("does not limit staff", async () => {
    mockFetch(routes());
    for (let i = 0; i < 4; i++) expect((await create({ email: "x@y.com" })).isError).toBe(false);
  });
});
