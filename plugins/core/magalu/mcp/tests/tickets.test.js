/**
 * SAC ticket tools against a mocked Magalu API.
 */
import { createRequire } from "node:module";
import { describe, it, expect, beforeEach, afterEach } from "vitest";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch, STAFF, ANON } = require("./harness");
const F = require("./fixtures");
const { registerTicketTools } = require("../tools/tickets");

const VERIFIED = (email) => ({
  _meta: { "chat.hay/customer": { trust: "verified", source: "webchat", email } },
});

let server;
const realFetch = global.fetch;

beforeEach(() => {
  process.env.MAGALU_ACCESS_TOKEN = "magalu-test-token";
  process.env.MAGALU_TICKET_AUTHOR = "Equipe Loja Teste";
  server = createFakeServer();
  registerTicketTools(server);
});

afterEach(() => {
  global.fetch = realFetch;
  delete process.env.MAGALU_ACCESS_TOKEN;
  delete process.env.MAGALU_TICKET_AUTHOR;
});

/** Ticket search by protocol (and by order code), the order, and the messages. */
function ticketRoutes({ tickets = [F.ticket()], byProtocol = true, messages = F.messages } = {}) {
  return [
    {
      path: "/seller/v0/tickets",
      reply: ({ query }) => {
        if (query.get("protocol")) return { results: byProtocol ? tickets : [] };
        if (query.get("order__code")) return { results: tickets };
        return { results: tickets };
      },
    },
    { path: `/seller/v0/tickets/${F.TICKET_ID}`, reply: () => tickets[0] },
    { path: `/seller/v0/tickets/${F.TICKET_ID}/messages`, reply: () => ({ meta: { links: {} }, results: messages }) },
    { path: `/seller/v1/orders/${F.ORDER_CODE}`, reply: () => F.order() },
  ];
}

describe("magalu_list_tickets", () => {
  it("lists tickets waiting for the seller, soonest deadline first", async () => {
    const { calls } = mockFetch(ticketRoutes());
    const res = await server.call("magalu_list_tickets", {}, STAFF);
    expect(res.isError).toBe(false);
    expect(res.data.tickets[0]).toMatchObject({
      protocol: F.PROTOCOL,
      statusText: "waiting for the seller's answer",
      waitingFor: "seller",
      answerBy: "2026-11-20T13:42:46",
      orderCode: F.ORDER_CODE,
    });
    expect(calls[0].query.get("status")).toBe("waiting_seller");
    expect(calls[0].query.get("_sort")).toBe("due_date:asc");
  });

  it("maps lenient filters", async () => {
    const { calls } = mockFetch(ticketRoutes());
    await server.call("magalu_list_tickets", { status: "all", type: "Entrega", due_before: "2026-11-30" }, STAFF);
    expect(calls[0].query.get("status")).toBeNull();
    expect(calls[0].query.get("type")).toBe("shipping");
    expect(calls[0].query.get("due_date_lte")).toBe("2026-11-30T23:59:59-03:00");
  });

  it("rejects a type Magalu cannot filter by", async () => {
    const { calls } = mockFetch([]);
    const res = await server.call("magalu_list_tickets", { type: "exchange" }, STAFF);
    expect(res.error.code).toBe("BAD_INPUT");
    expect(calls).toHaveLength(0);
  });

  it("is refused to anyone but the seller's team, before Magalu is called", async () => {
    const { calls } = mockFetch([]);
    const res = await server.call("magalu_list_tickets", {}, VERIFIED(F.EMAIL));
    expect(res.error.code).toBe("PRECONDITION");
    expect(calls).toHaveLength(0);
  });

  it("maps a missing permission to SCOPE_MISSING", async () => {
    mockFetch([{ path: "/seller/v0/tickets", reply: () => ({ status: 403, body: { slug: "FORBIDDEN", message: "Forbidden" } }) }]);
    const res = await server.call("magalu_list_tickets", {}, STAFF);
    expect(res.error.code).toBe("SCOPE_MISSING");
    expect(res.error.message).toContain("reconnect");
  });
});

describe("magalu_get_ticket", () => {
  it("shows the seller's team every message, with authors and moderation", async () => {
    const { calls } = mockFetch(ticketRoutes());
    const res = await server.call("magalu_get_ticket", { ticket: `Protocolo ${F.PROTOCOL}` }, STAFF);
    expect(res.isError).toBe(false);
    expect(res.data.ticket).toMatchObject({ protocol: F.PROTOCOL, type: "shipping", reason: "delivery_delay" });
    expect(res.data.messages.map((m) => m.from)).toEqual(["customer", "magalu", "seller"]);
    expect(res.data.messages[2]).toMatchObject({
      author: "João Interno",
      moderation: "rejected",
      blockedFor: ["Dados sensíveis"],
    });
    expect(res.data.next).toContain("magalu_answer_ticket");
    expect(calls[0].query.get("protocol")).toBe(F.PROTOCOL);
    // Staff never needs the order fetched.
    expect(calls.some((c) => c.path.startsWith("/seller/v1/orders"))).toBe(false);
  });

  it("shows a customer only the messages exchanged with them, after the identity check", async () => {
    mockFetch(ticketRoutes());
    const res = await server.call(
      "magalu_get_ticket",
      { ticket: F.PROTOCOL, email: F.EMAIL },
      ANON,
    );
    expect(res.isError).toBe(false);
    expect(res.data.messages).toHaveLength(1);
    expect(res.data.messages[0]).toMatchObject({ from: "customer", text: "Meu pedido está atrasado, quando chega?" });
    expect(res.text).not.toContain("João Interno");
    expect(res.text).not.toContain("Lojista");
    expect(res.text).not.toContain("98765");
    expect(res.data.next).toBeUndefined();
  });

  it("opens a ticket for the customer core verified", async () => {
    mockFetch(ticketRoutes());
    const res = await server.call("magalu_get_ticket", { ticket: F.TICKET_ID }, VERIFIED(F.EMAIL));
    expect(res.isError).toBe(false);
  });

  it("refuses a customer whose email does not match, before reading any message", async () => {
    const { calls } = mockFetch(ticketRoutes());
    const res = await server.call(
      "magalu_get_ticket",
      { ticket: F.PROTOCOL, email: "other@example.com" },
      ANON,
    );
    expect(res.error).toMatchObject({ code: "PRECONDITION", details: { reason: "IDENTITY_MISMATCH" } });
    expect(calls.some((c) => c.path.endsWith("/messages"))).toBe(false);
    expect(res.text).not.toContain(F.PROTOCOL);
  });

  it("finds the tickets of an order number when no protocol matches", async () => {
    const { calls } = mockFetch(ticketRoutes({ byProtocol: false }));
    const res = await server.call("magalu_get_ticket", { ticket: F.ORDER_CODE }, STAFF);
    expect(res.isError).toBe(false);
    expect(calls[1].query.get("order__code")).toBe(F.ORDER_CODE);
  });

  it("asks which ticket when an order has several open ones", async () => {
    const second = F.ticket({ id: "9f6a64a6-0b9e-4c1c-8242-34828585f0dc", protocol: "202611000001999", type: "cancellation" });
    mockFetch(ticketRoutes({ tickets: [F.ticket(), second], byProtocol: false }));
    const res = await server.call("magalu_get_ticket", { ticket: F.ORDER_CODE }, STAFF);
    expect(res.error.code).toBe("PRECONDITION");
    expect(res.error.details.matches.map((m) => m.protocol)).toEqual([F.PROTOCOL, "202611000001999"]);
  });

  it("does not show the matches of an ambiguous order to someone who does not own it", async () => {
    const second = F.ticket({ id: "9f6a64a6-0b9e-4c1c-8242-34828585f0dc", protocol: "202611000001999" });
    mockFetch(ticketRoutes({ tickets: [F.ticket(), second], byProtocol: false }));
    const res = await server.call("magalu_get_ticket", { ticket: F.ORDER_CODE, email: "x@example.com" }, ANON);
    expect(res.error.code).toBe("PRECONDITION");
    expect(res.text).not.toContain("202611000001999");
  });

  it("says when no ticket matches", async () => {
    mockFetch([{ path: "/seller/v0/tickets", reply: () => ({ results: [] }) }]);
    const res = await server.call("magalu_get_ticket", { ticket: "123456" }, STAFF);
    expect(res.error.code).toBe("NOT_FOUND");
    expect(res.error.message).toContain("protocol");
  });

  it("maps a ticket id Magalu does not know to NOT_FOUND", async () => {
    mockFetch([{ path: `/seller/v0/tickets/${F.TICKET_ID}`, reply: () => ({ status: 404, body: { message: "Not found" } }) }]);
    const res = await server.call("magalu_get_ticket", { ticket: F.TICKET_ID }, STAFF);
    expect(res.error.code).toBe("NOT_FOUND");
  });
});

describe("magalu_answer_ticket", () => {
  const postRoute = (reply) => ({
    method: "POST",
    path: `/seller/v0/tickets/${F.TICKET_ID}/messages`,
    reply: reply || (() => ({ status: 202, body: { transaction_id: "tx-1", links: [{ path: "/seller/v0/transactions/tx-1" }] } })),
  });

  it("posts the reply to the customer with the configured author", async () => {
    const { calls } = mockFetch([...ticketRoutes(), postRoute()]);
    const res = await server.call(
      "magalu_answer_ticket",
      { ticket: F.PROTOCOL, text: "  Olá Ana! Seu pedido saiu para entrega hoje.  " },
      STAFF,
    );
    expect(res.isError).toBe(false);
    expect(res.data).toMatchObject({ ticket: F.PROTOCOL, to: "customer", transactionId: "tx-1" });
    expect(res.data.summary).toContain("Do not send it again");
    const post = calls.find((c) => c.method === "POST");
    expect(post.body).toEqual({
      message: "Olá Ana! Seu pedido saiu para entrega hoje.",
      destination: "customer",
      owner: { name: "Equipe Loja Teste", code: "ai-assistant" },
    });
  });

  it("can write to Magalu's SAC team instead", async () => {
    const { calls } = mockFetch([...ticketRoutes(), postRoute()]);
    const res = await server.call(
      "magalu_answer_ticket",
      { ticket: F.PROTOCOL, text: "Nota fiscal enviada, aguardamos a coleta.", to: "magalu" },
      STAFF,
    );
    expect(res.data.to).toBe("magalu");
    expect(calls.find((c) => c.method === "POST").body.destination).toBe("channel");
  });

  it("is refused to a customer, even a verified one, before Magalu is called", async () => {
    for (const extra of [ANON, VERIFIED(F.EMAIL)]) {
      const { calls } = mockFetch([...ticketRoutes(), postRoute()]);
      const res = await server.call("magalu_answer_ticket", { ticket: F.PROTOCOL, text: "Oi" }, extra);
      expect(res.error.code).toBe("PRECONDITION");
      expect(calls).toHaveLength(0);
    }
  });

  it("refuses contact details without calling Magalu", async () => {
    for (const text of ["Escreva para loja@example.com", "Chame no WhatsApp", "Ligue (11) 98765-4321"]) {
      const { calls } = mockFetch([...ticketRoutes(), postRoute()]);
      const res = await server.call("magalu_answer_ticket", { ticket: F.PROTOCOL, text }, STAFF);
      expect(res.error.code).toBe("BAD_INPUT");
      expect(calls).toHaveLength(0);
    }
  });

  it("lets order, protocol and tracking numbers through", async () => {
    mockFetch([...ticketRoutes(), postRoute()]);
    const res = await server.call(
      "magalu_answer_ticket",
      { ticket: F.PROTOCOL, text: `Pedido ${F.ORDER_CODE}, rastreio BR123456789BR: https://rastreio.example.com/abc` },
      STAFF,
    );
    expect(res.isError).toBe(false);
  });

  it("refuses an empty or too long reply", async () => {
    mockFetch([]);
    expect((await server.call("magalu_answer_ticket", { ticket: F.PROTOCOL, text: "   " }, STAFF)).error.code).toBe("BAD_INPUT");
    const long = await server.call("magalu_answer_ticket", { ticket: F.PROTOCOL, text: "a".repeat(3001) }, STAFF);
    expect(long.error.code).toBe("BAD_INPUT");
    expect(long.error.message).toContain("3000");
  });

  it("does not post on a closed ticket", async () => {
    const { calls } = mockFetch([...ticketRoutes({ tickets: [F.ticket({ status: "closed", closed: true })] }), postRoute()]);
    const res = await server.call("magalu_answer_ticket", { ticket: F.PROTOCOL, text: "Oi" }, STAFF);
    expect(res.error.code).toBe("PRECONDITION");
    expect(res.error.message).toContain("closed");
    expect(calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("turns Magalu's refusal into an instruction", async () => {
    mockFetch([
      ...ticketRoutes(),
      postRoute(() => ({ status: 400, body: { slug: "BAD_REQUEST", message: "Não é possível adicionar mensagens em tickets fechados." } })),
    ]);
    const res = await server.call("magalu_answer_ticket", { ticket: F.PROTOCOL, text: "Oi" }, STAFF);
    expect(res.error.code).toBe("PRECONDITION");
    expect(res.error.message).toContain("tickets fechados");
    expect(res.error.message).toContain("Nothing was sent");
  });

  it("never replays the post after a server error", async () => {
    let posts = 0;
    mockFetch([
      ...ticketRoutes(),
      postRoute(() => {
        posts += 1;
        return { status: 502, body: { slug: "BAD_GATEWAY", message: "Bad gateway" } };
      }),
    ]);
    const res = await server.call("magalu_answer_ticket", { ticket: F.PROTOCOL, text: "Oi" }, STAFF);
    expect(res.error.code).toBe("OUTCOME_UNKNOWN");
    expect(posts).toBe(1);
  });

  it("never replays the post after a network failure", async () => {
    let posts = 0;
    const { fetchMock } = mockFetch(ticketRoutes());
    global.fetch = async (input, init = {}) => {
      if ((init.method || "GET") === "POST") {
        posts += 1;
        throw new Error("socket hang up");
      }
      return fetchMock(input, init);
    };
    const res = await server.call("magalu_answer_ticket", { ticket: F.PROTOCOL, text: "Oi" }, STAFF);
    expect(res.error.code).toBe("OUTCOME_UNKNOWN");
    expect(res.error.message).toContain("Check the ticket");
    expect(posts).toBe(1);
  });

  it("falls back to the default author name", async () => {
    delete process.env.MAGALU_TICKET_AUTHOR;
    const { calls } = mockFetch([...ticketRoutes(), postRoute()]);
    await server.call("magalu_answer_ticket", { ticket: F.PROTOCOL, text: "Oi" }, STAFF);
    expect(calls.find((c) => c.method === "POST").body.owner.name).toBe("Atendimento");
  });
});
