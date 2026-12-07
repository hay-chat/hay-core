import { createRequire } from "node:module";
import { describe, it, expect, beforeEach } from "vitest";

const require = createRequire(import.meta.url);
const {
  createFakeServer,
  mockFetch,
  asVerified,
  AS_STAFF,
  ANONYMOUS,
  ANA,
  TICKET,
  TOKEN,
} = require("./harness");
const { registerTicketTools } = require("../tools/tickets");

let server;
beforeEach(() => {
  server = createFakeServer();
  registerTicketTools(server);
});

const ticketRoute = (ticket = TICKET) => ({
  path: "/tickets",
  reply: ({ query }) => {
    expect(query.get("id")).toBe(String(ticket.id));
    return ticket;
  },
});
const patchRoute = () => ({
  method: "PATCH",
  path: "/tickets",
  reply: () => ({ status: 200, body: "" }),
});

describe("movidesk_get_ticket", () => {
  it("returns the ticket and its latest public messages, leaving internal and deleted ones out", async () => {
    mockFetch([ticketRoute()]);
    const res = await server.call("movidesk_get_ticket", { ticket_id: "#42" });
    expect(res.isError).toBe(false);
    expect(res.data.ticket).toMatchObject({
      id: 42,
      status: "in progress",
      category: "Problema",
      urgency: "Média",
      assigned: true,
    });
    expect(res.data.latestPublicMessages).toEqual([
      { from: "customer", at: "2026-11-30T10:00:00", text: "Minha caneca chegou quebrada." },
      { from: "team", at: "2026-11-30T12:00:00", text: "Estamos verificando." },
    ]);
    expect(res.text).not.toContain("VIP, reembolso");
    expect(res.text).not.toContain("apagada");
    // No staff emails, team names or tags reach the customer.
    expect(res.text).not.toContain("maria@acme.test");
    expect(res.text).not.toContain("Financeiro");
    expect(res.data.summary).toMatch(/assigned to an agent/);
  });

  it("shows nothing to an unverified visitor and spends no request", async () => {
    const { calls } = mockFetch([ticketRoute()]);
    const res = await server.call("movidesk_get_ticket", { ticket_id: 42 }, ANONYMOUS);
    expect(res.error.code).toBe("PRECONDITION");
    expect(calls).toHaveLength(0);
  });

  it("refuses a verified customer who is not a client on the ticket", async () => {
    mockFetch([ticketRoute()]);
    const res = await server.call(
      "movidesk_get_ticket",
      { ticket_id: 42 },
      asVerified("bob@x.com"),
    );
    expect(res.error.code).toBe("NOT_FOUND");
    expect(res.text).not.toContain("Caneca");
  });

  it("answers a verified customer the same for a missing ticket and someone else's", async () => {
    mockFetch([ticketRoute()]);
    const theirs = await server.call("movidesk_get_ticket", { ticket_id: 42 }, asVerified("bob@x.com"));
    mockFetch([{ path: "/tickets", reply: () => ({ status: 404, body: "" }) }]);
    const missing = await server.call("movidesk_get_ticket", { ticket_id: 42 }, asVerified("bob@x.com"));
    expect(theirs.text).toBe(missing.text);
  });

  it("lets staff read any ticket", async () => {
    mockFetch([ticketRoute()]);
    const res = await server.call("movidesk_get_ticket", { ticket_id: 42 }, AS_STAFF);
    expect(res.data.ticket.id).toBe(42);
  });

  it("says the ticket does not exist when Movidesk returns nothing or 404", async () => {
    mockFetch([{ path: "/tickets", reply: () => ({ status: 200, body: "" }) }]);
    let res = await server.call("movidesk_get_ticket", { ticket_id: 7 });
    expect(res.error.code).toBe("NOT_FOUND");
    expect(res.error.message).toMatch(/movidesk_find_customer/);
    mockFetch([{ path: "/tickets", reply: () => ({ status: 404, body: "" }) }]);
    res = await server.call("movidesk_get_ticket", { ticket_id: 7 });
    expect(res.error.code).toBe("NOT_FOUND");
  });

  it("refuses a ticket id without digits", async () => {
    const res = await server.call("movidesk_get_ticket", { ticket_id: "abc" });
    expect(res.error.code).toBe("BAD_INPUT");
  });
});

describe("movidesk_create_ticket", () => {
  it("opens a ticket for the verified customer under their existing record, in one POST", async () => {
    const { writes } = mockFetch([
      { path: "/persons", reply: () => [ANA] },
      { method: "POST", path: "/tickets", reply: () => ({ status: 200, body: 1234 }) },
    ]);
    const res = await server.call("movidesk_create_ticket", {
      subject: "Reembolso da caneca",
      summary: "Quer reembolso da caneca quebrada.",
      transcript: "Ana: quebrou\nHay: sinto muito",
      tags: "refund",
    });
    expect(res.isError).toBe(false);
    expect(res.data).toMatchObject({ created: true, ticketId: "1234", identityVerified: true });
    expect(writes()).toHaveLength(1);
    const { body, query } = writes()[0];
    expect(query.get("returnAllProperties")).toBe("false");
    expect(body).toMatchObject({
      type: 2,
      subject: "Reembolso da caneca",
      createdBy: { id: "agent-9" },
      clients: [{ id: "501", personType: 1, profileType: 2 }],
      tags: ["hay_chat_handoff", "refund"],
    });
    expect(body.actions[0]).toMatchObject({ type: 2, createdBy: { id: "agent-9" } });
    expect(body.actions[0].description).not.toContain("caneca");
    expect(body.actions[1].type).toBe(1);
    expect(body.actions[1].description).toContain("Quer reembolso");
    expect(body.actions[1].description).toContain("Ana: quebrou<br>Hay: sinto muito");
  });

  it("marks a ticket for an unverified caller and answers the same whether or not the email is known", async () => {
    const run = async (people) => {
      const { writes } = mockFetch([
        { path: "/persons", reply: () => people },
        { method: "POST", path: "/persons", reply: () => ({ status: 200, body: { id: "900" } }) },
        { method: "POST", path: "/tickets", reply: () => ({ status: 200, body: 55 }) },
      ]);
      const res = await server.call(
        "movidesk_create_ticket",
        { subject: "Ajuda", summary: "Quer ajuda <b>já</b>", email: "ana@example.com" },
        ANONYMOUS,
      );
      return { res, writes: writes() };
    };
    const known = await run([ANA]);
    const unknown = await run([]);
    expect(known.res.data).toEqual(unknown.res.data);
    expect(known.res.text).not.toContain("Ana Souza");
    expect(known.res.data.identityVerified).toBe(false);

    const ticket = known.writes.find((w) => w.path === "/tickets").body;
    expect(ticket.tags).toContain("hay_identity_unverified");
    expect(ticket.actions[0].description).not.toContain("ajuda");
    expect(ticket.actions[1].description).toMatch(/^Identity not verified/);
    expect(ticket.actions[1].description).toContain("&lt;b&gt;já&lt;/b&gt;");

    // Unknown email: a new client person is registered first.
    expect(unknown.writes.map((w) => w.path)).toEqual(["/persons", "/tickets"]);
    expect(unknown.writes[0].body).toMatchObject({
      isActive: true,
      personType: 1,
      profileType: 2,
      emails: [{ email: "ana@example.com", isDefault: true }],
    });
    expect(unknown.writes[1].body.clients).toEqual([{ id: "900", personType: 1, profileType: 2 }]);
  });

  it("keeps an unverified caller's phone out of the client record when an email is given", async () => {
    // Otherwise a phone Movidesk rejects would fail only for unknown emails (an oracle).
    const { writes } = mockFetch([
      { path: "/persons", reply: () => [] },
      { method: "POST", path: "/persons", reply: () => ({ status: 200, body: { id: "902" } }) },
      { method: "POST", path: "/tickets", reply: () => ({ status: 200, body: 57 }) },
    ]);
    const res = await server.call(
      "movidesk_create_ticket",
      { subject: "x", summary: "y", email: "new@example.com", phone: "+55 11 98888-7777" },
      ANONYMOUS,
    );
    expect(res.isError).toBe(false);
    const [person, ticket] = writes();
    expect(person.body.contacts).toBeUndefined();
    expect(ticket.body.actions[1].description).toContain("Phone: +55 11 98888-7777");
    expect(ticket.body.actions[1].description).toContain("Email: new@example.com");
  });

  it("never files a ticket under an agent who shares the email", async () => {
    const { writes } = mockFetch([
      { path: "/persons", reply: () => [{ ...ANA, id: "agent-3", profileType: 1 }] },
      { method: "POST", path: "/persons", reply: () => ({ status: 200, body: "901" }) },
      { method: "POST", path: "/tickets", reply: () => ({ status: 200, body: 56 }) },
    ]);
    await server.call(
      "movidesk_create_ticket",
      { subject: "x", summary: "y", email: "ana@example.com" },
      ANONYMOUS,
    );
    expect(writes()[1].body.clients[0].id).toBe("901");
  });

  it("refuses a verified customer opening a ticket as someone else", async () => {
    const { calls } = mockFetch([]);
    const res = await server.call("movidesk_create_ticket", {
      subject: "x",
      summary: "y",
      email: "bob@example.com",
    });
    expect(res.error.code).toBe("PRECONDITION");
    expect(calls).toHaveLength(0);
  });

  it("asks for a way to reach the customer, and a name with a phone", async () => {
    let res = await server.call(
      "movidesk_create_ticket",
      { subject: "x", summary: "y" },
      ANONYMOUS,
    );
    expect(res.error.code).toBe("BAD_INPUT");
    res = await server.call(
      "movidesk_create_ticket",
      { subject: "x", summary: "y", phone: "+55 11 90000-0000" },
      ANONYMOUS,
    );
    expect(res.error.message).toMatch(/name/);
  });

  it("does not open a second ticket when the outcome is unknown", async () => {
    const { writes } = mockFetch([
      { path: "/persons", reply: () => [ANA] },
      { method: "POST", path: "/tickets", reply: () => ({ status: 503, body: "" }) },
    ]);
    const res = await server.call("movidesk_create_ticket", { subject: "x", summary: "y" });
    expect(res.error.code).toBe("OUTCOME_UNKNOWN");
    expect(writes()).toHaveLength(1);
  });

  it("relays a refused ticket without the key", async () => {
    mockFetch([
      { path: "/persons", reply: () => [ANA] },
      {
        method: "POST",
        path: "/tickets",
        reply: () => ({ status: 400, body: `Bad request for ?token=${TOKEN}` }),
      },
    ]);
    const res = await server.call("movidesk_create_ticket", { subject: "x", summary: "y" });
    expect(res.error.code).toBe("BAD_INPUT");
    expect(res.text).not.toContain(TOKEN);
  });
});

describe("movidesk_add_reply / movidesk_add_note", () => {
  it("adds a public action as the configured agent, without touching clients", async () => {
    const { writes } = mockFetch([ticketRoute(), patchRoute()]);
    const res = await server.call("movidesk_add_reply", {
      ticket_id: 42,
      message: "Já enviamos <3",
    });
    expect(res.data).toMatchObject({ added: true, ticketId: 42 });
    const [patch] = writes();
    expect(patch.query.get("id")).toBe("42");
    expect(patch.body).toEqual({
      actions: [{ type: 2, description: "Já enviamos &lt;3", createdBy: { id: "agent-9" } }],
    });
  });

  it("adds an internal action for a note", async () => {
    const { writes } = mockFetch([ticketRoute(), patchRoute()]);
    const res = await server.call("movidesk_add_note", {
      ticket_id: 42,
      note: "Endereço confirmado",
    });
    expect(res.data.summary).toMatch(/internal note/);
    expect(writes()[0].body.actions[0]).toMatchObject({
      type: 1,
      description: "Endereço confirmado",
    });
  });

  it("never writes for an unverified visitor or another customer", async () => {
    for (const [tool, args] of [
      ["movidesk_add_reply", { ticket_id: 42, message: "oi" }],
      ["movidesk_add_note", { ticket_id: 42, note: "oi" }],
    ]) {
      let mock = mockFetch([ticketRoute(), patchRoute()]);
      let res = await server.call(tool, args, ANONYMOUS);
      expect(res.error.code).toBe("PRECONDITION");
      expect(mock.writes()).toHaveLength(0);

      mock = mockFetch([ticketRoute(), patchRoute()]);
      res = await server.call(tool, args, asVerified("bob@x.com"));
      expect(res.error.code).toBe("NOT_FOUND");
      expect(mock.writes()).toHaveLength(0);
    }
  });

  it("refuses an empty message before any request", async () => {
    const { calls } = mockFetch([]);
    const res = await server.call("movidesk_add_reply", { ticket_id: 42, message: "  " });
    expect(res.error.code).toBe("BAD_INPUT");
    expect(calls).toHaveLength(0);
  });

  it("says a failed PATCH may have been saved and must be checked, not retried", async () => {
    const { writes } = mockFetch([
      ticketRoute(),
      { method: "PATCH", path: "/tickets", reply: () => ({ status: 500, body: "" }) },
    ]);
    const res = await server.call("movidesk_add_reply", { ticket_id: 42, message: "oi" });
    expect(res.error.code).toBe("OUTCOME_UNKNOWN");
    expect(res.error.message).toMatch(/movidesk_get_ticket/);
    expect(writes()).toHaveLength(1);
  });

  it("maps a rejected key to AUTH_FAILED", async () => {
    mockFetch([{ path: "/tickets", reply: () => ({ status: 401, body: "" }) }]);
    const res = await server.call("movidesk_add_note", { ticket_id: 42, note: "x" });
    expect(res.error.code).toBe("AUTH_FAILED");
  });
});
