/**
 * Who may use which tool: the helpdesk directory and set-up are for the team,
 * a customer reaches only the tickets they are the requester of.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../zendesk-client.js", () => {
  const calls = {};
  const zendeskClient = new Proxy(calls, {
    get: (target, name) => (target[name] ??= vi.fn(async () => ({}))),
  });
  return { zendeskClient };
});

const { zendeskClient } = await import("../zendesk-client.js");
const { ticketsTools } = await import("../tools/tickets.js");
const { usersTools } = await import("../tools/users.js");
const { organizationsTools } = await import("../tools/organizations.js");
const { groupsTools } = await import("../tools/groups.js");
const { macrosTools } = await import("../tools/macros.js");
const { viewsTools } = await import("../tools/views.js");
const { triggersTools } = await import("../tools/triggers.js");
const { automationsTools } = await import("../tools/automations.js");
const { searchTools } = await import("../tools/search.js");
const { talkTools } = await import("../tools/talk.js");
const { chatTools } = await import("../tools/chat.js");
const { default: toolRisk } = await import("../tool-risk.js");

const tools = [
  ticketsTools,
  usersTools,
  organizationsTools,
  groupsTools,
  macrosTools,
  viewsTools,
  triggersTools,
  automationsTools,
  searchTools,
  talkTools,
  chatTools,
].flat();

const as = (customer) => ({ _meta: { "chat.hay/customer": customer } });
const STAFF = as({ trust: "staff" });
const ANA = as({ trust: "verified", email: "ana@x.test" });
const NOBODY = as({ trust: "none" });

const run = (name, args, extra) => tools.find((t) => t.name === name).handler(args, extra);
const client = (name) => zendeskClient[name];
const calledMethods = () =>
  Object.getOwnPropertyNames(zendeskClient).filter(
    (name) => zendeskClient[name]?.mock?.calls.length,
  );

/** The ticket on record belongs to the user with this email. */
function ticketOf(email) {
  client("getTicket").mockResolvedValue({ ticket: { id: 42, requester_id: 7 } });
  client("getUser").mockResolvedValue({ user: { id: 7, email, phone: null } });
}

beforeEach(() => vi.clearAllMocks());

describe("directory and set-up reads", () => {
  const teamOnly = toolRisk.customerData.filter(
    (name) => name !== "list_tickets" && name !== "get_ticket",
  );

  it.each(teamOnly)("%s is for the team only", async (name) => {
    for (const extra of [ANA, NOBODY, undefined]) {
      const result = await run(name, { id: 1, query: "type:user" }, extra);
      expect(result.isError).toBe(true);
    }
    expect(calledMethods()).toEqual([]);
  });

  it.each(teamOnly)("%s still works for staff", async (name) => {
    const result = await run(name, { id: 1, query: "type:user" }, STAFF);
    expect(result.isError).toBeUndefined();
  });
});

describe("get_ticket", () => {
  it("returns the customer's own ticket", async () => {
    ticketOf("Ana@x.test");
    const result = await run("get_ticket", { id: 42 }, ANA);
    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain('"id": 42');
  });

  it("does not return another requester's ticket", async () => {
    ticketOf("bo@x.test");
    const result = await run("get_ticket", { id: 42 }, ANA);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).not.toContain("bo@x.test");
  });

  it("reads nothing for an unverified caller", async () => {
    const result = await run("get_ticket", { id: 42 }, NOBODY);
    expect(result.isError).toBe(true);
    expect(calledMethods()).toEqual([]);
  });

  it("returns any ticket to staff", async () => {
    ticketOf("bo@x.test");
    expect((await run("get_ticket", { id: 42 }, STAFF)).isError).toBeUndefined();
  });
});

describe("list_tickets", () => {
  it("searches only the verified customer's own tickets", async () => {
    await run("list_tickets", { per_page: 5 }, ANA);
    expect(client("search")).toHaveBeenCalledWith("type:ticket requester:ana@x.test", {
      per_page: 5,
    });
    expect(client("listTickets")).not.toHaveBeenCalled();
  });

  it.each([
    ["an unverified caller", NOBODY],
    ["a caller with no email", as({ trust: "verified", phone: "+351912345678" })],
    [
      "an address that would add search terms",
      as({ trust: "verified", email: "ana@x.test requester:bo@x.test" }),
    ],
    ["a wildcard address", as({ trust: "verified", email: "*@x.test" })],
  ])("lists nothing for %s", async (_label, extra) => {
    const result = await run("list_tickets", {}, extra);
    expect(result.isError).toBe(true);
    expect(calledMethods()).toEqual([]);
  });

  it("lists every ticket for staff", async () => {
    await run("list_tickets", { page: 2 }, STAFF);
    expect(client("listTickets")).toHaveBeenCalledWith({ page: 2 });
  });
});

describe("update_ticket", () => {
  it("refuses an unverified caller", async () => {
    const result = await run("update_ticket", { id: 42, comment: "hi" }, NOBODY);
    expect(result.isError).toBe(true);
    expect(client("updateTicket")).not.toHaveBeenCalled();
  });

  it("refuses a ticket the customer did not request", async () => {
    ticketOf("bo@x.test");
    const result = await run("update_ticket", { id: 42, comment: "hi" }, ANA);
    expect(result.isError).toBe(true);
    expect(client("updateTicket")).not.toHaveBeenCalled();
  });

  it("lets the requester comment and nothing else", async () => {
    ticketOf("ana@x.test");
    const refused = await run("update_ticket", { id: 42, comment: "hi", status: "solved" }, ANA);
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toContain("status");
    expect(client("updateTicket")).not.toHaveBeenCalled();

    const sent = await run("update_ticket", { id: 42, comment: "hi" }, ANA);
    expect(sent.isError).toBeUndefined();
    expect(client("updateTicket")).toHaveBeenCalledWith(42, { comment: { body: "hi" } });
  });

  it("lets staff change any field", async () => {
    await run("update_ticket", { id: 42, status: "solved" }, STAFF);
    expect(client("updateTicket")).toHaveBeenCalledWith(42, { status: "solved" });
  });
});

describe("create_ticket", () => {
  const args = {
    subject: "Help",
    comment: "Broken",
    requester_id: 5,
    assignee_id: 6,
    group_id: 7,
    status: "solved",
    tags: ["web"],
  };
  const sent = () => JSON.parse(JSON.stringify(client("createTicket").mock.calls[0][0]));

  it("marks an unverified caller's ticket and ignores routing fields", async () => {
    await run("create_ticket", args, NOBODY);
    expect(sent()).toEqual({
      subject: "Help",
      comment: { body: "Broken" },
      tags: ["web", "hay_identity_unverified"],
    });
  });

  it("files a verified customer's ticket under their own email", async () => {
    await run("create_ticket", args, ANA);
    expect(sent()).toEqual({
      subject: "Help",
      comment: { body: "Broken" },
      requester: { name: "ana", email: "ana@x.test" },
      tags: ["web"],
    });
  });

  it("sends what staff ask for", async () => {
    await run("create_ticket", args, STAFF);
    expect(sent()).toMatchObject({
      requester_id: 5,
      assignee_id: 6,
      group_id: 7,
      status: "solved",
      tags: ["web"],
    });
  });
});
