import { describe, expect, it, vi } from "vitest";
import type { TicketCreateRequest } from "@hay/plugin-sdk";
import {
  createTicket,
  HANDOFF_DESCRIPTION,
  HAY_TICKET_TAG,
  readTicketForm,
  toMovideskTicket,
} from "./tickets";

const TOKEN = "secret-token-123";
const conn = { token: TOKEN, agentId: "agent-9" };
const client = { id: "501", personType: 1, profileType: 2 };

function request(overrides: Partial<TicketCreateRequest> = {}): TicketCreateRequest {
  return {
    subject: "Refund for order #1001",
    summary: "The customer wants a refund for a damaged mug.",
    transcript: "Ana: my mug arrived broken\nAgent: I'm sorry to hear that",
    requester: { name: "Ana", email: "ana@example.com" },
    fields: {},
    conversation: { id: "c1", url: "https://app.hay.chat/conversations/c1", channel: "web" },
    ...overrides,
  };
}

function reply(status: number, body: unknown): Response {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
}

type Call = { url: URL; method: string; body: unknown };

function stub(handler: (call: Call) => Response) {
  const calls: Call[] = [];
  const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const call = {
      url: new URL(String(url)),
      method: init?.method ?? "GET",
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    };
    calls.push(call);
    return handler(call);
  });
  return { calls, fetchImpl: fetchImpl as unknown as typeof fetch };
}

describe("toMovideskTicket", () => {
  it("opens a public ticket whose customer-visible action is a neutral line", () => {
    const ticket = toMovideskTicket(request(), "agent-9", client);
    expect(ticket).toMatchObject({
      type: 2,
      subject: "Refund for order #1001",
      createdBy: { id: "agent-9" },
      clients: [client],
      tags: [HAY_TICKET_TAG],
    });
    const actions = ticket.actions as { type: number; description: string }[];
    expect(actions[0]).toMatchObject({ type: 2, description: HANDOFF_DESCRIPTION });
    expect(actions[1].type).toBe(1);
    expect(actions[1].description).toContain("The customer wants a refund");
    expect(actions[1].description).toContain("Email: ana@example.com");
    expect(actions[1].description).toContain("https://app.hay.chat/conversations/c1");
    expect(actions[1].description).toContain("Ana: my mug arrived broken<br>Agent: I'm sorry");
  });

  it("maps the prefilled category, urgency and tags", () => {
    const ticket = toMovideskTicket(
      request({
        fields: { category: " Financeiro ", urgency: "Alta", tags: "VIP, after_hours", x: "1" },
      }),
      "agent-9",
      client,
    );
    expect(ticket.category).toBe("Financeiro");
    expect(ticket.urgency).toBe("Alta");
    expect(ticket.tags).toEqual([HAY_TICKET_TAG, "VIP", "after_hours"]);
    expect(ticket).not.toHaveProperty("x");
  });
});

describe("readTicketForm", () => {
  it("offers category, urgency and tags without calling Movidesk", () => {
    const form = readTicketForm();
    expect(form.ok && form.fields.map((f) => f.key)).toEqual(["category", "urgency", "tags"]);
  });
});

describe("createTicket", () => {
  it("files the ticket under the existing client in one POST", async () => {
    const { calls, fetchImpl } = stub(({ method }) =>
      method === "GET"
        ? reply(200, [{ id: "501", personType: 1, profileType: 2 }])
        : reply(200, 77),
    );
    const result = await createTicket(conn, request(), fetchImpl);
    expect(result).toEqual({ ok: true, ticketId: "77" });
    expect(calls.map((c) => `${c.method} ${c.url.pathname}`)).toEqual([
      "GET /public/v1/persons",
      "POST /public/v1/tickets",
    ]);
    expect(calls[0].url.searchParams.get("token")).toBe(TOKEN);
    expect(calls[0].url.searchParams.get("$filter")).toBe(
      "Emails/any(e: e/email eq 'ana@example.com')",
    );
    expect((calls[1].body as { clients: unknown }).clients).toEqual([client]);
  });

  it("registers a new client when nobody has the email (and never uses an agent)", async () => {
    const { calls, fetchImpl } = stub(({ method, url }) => {
      if (method === "GET") return reply(200, [{ id: "agent-3", profileType: 1 }]);
      return url.pathname.endsWith("/persons") ? reply(200, { id: "900" }) : reply(200, 78);
    });
    const result = await createTicket(
      conn,
      request({ requester: { email: "ana@example.com", phone: "+55 11 90000-0000" } }),
      fetchImpl,
    );
    expect(result).toMatchObject({ ok: true, ticketId: "78" });
    expect(calls[1].body).toMatchObject({
      isActive: true,
      personType: 1,
      profileType: 2,
      businessName: "ana@example.com",
      emails: [{ email: "ana@example.com", isDefault: true }],
      contacts: [{ contact: "+55 11 90000-0000", isDefault: true }],
    });
    expect((calls[2].body as { clients: { id: string }[] }).clients[0].id).toBe("900");
  });

  it("registers a phone-only requester without a lookup", async () => {
    const { calls, fetchImpl } = stub(({ url }) =>
      url.pathname.endsWith("/persons") ? reply(200, "901") : reply(200, 79),
    );
    await createTicket(conn, request({ requester: { phone: "+55 11 90000-0000" } }), fetchImpl);
    expect(calls.map((c) => c.method)).toEqual(["POST", "POST"]);
  });

  it("reports a rejected key as NOT_CONNECTED", async () => {
    const { fetchImpl } = stub(() => reply(401, ""));
    expect(await createTicket(conn, request(), fetchImpl)).toMatchObject({
      ok: false,
      code: "NOT_CONNECTED",
    });
  });

  it("maps a refusal to INVALID_FIELDS without the key", async () => {
    const { fetchImpl } = stub(({ method }) =>
      method === "GET"
        ? reply(200, [])
        : reply(400, { message: `Categoria inválida token=${TOKEN}` }),
    );
    const result = await createTicket(conn, request(), fetchImpl);
    expect(result).toMatchObject({ ok: false, code: "INVALID_FIELDS" });
    expect(JSON.stringify(result)).not.toContain(TOKEN);
    expect(JSON.stringify(result)).toContain("Categoria inválida");
  });

  it("maps an outage to PROVIDER_ERROR without quoting the URL", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new TypeError(`fetch failed ?token=${TOKEN}`);
    }) as unknown as typeof fetch;
    const result = await createTicket(conn, request(), fetchImpl);
    expect(result).toMatchObject({ ok: false, code: "PROVIDER_ERROR" });
    expect(JSON.stringify(result)).not.toContain(TOKEN);
  });

  it("maps a rate limit to PROVIDER_ERROR", async () => {
    const { fetchImpl } = stub(() => reply(429, ""));
    expect(await createTicket(conn, request(), fetchImpl)).toMatchObject({
      ok: false,
      code: "PROVIDER_ERROR",
    });
  });
});
