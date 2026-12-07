import { describe, expect, it, vi } from "vitest";
import type { TicketCreateRequest } from "@hay/plugin-sdk";
import { createTicket, HAY_TICKET_TAG, readTicketForm, toGorgiasTicket } from "./tickets";

const connection = { mode: "apiKey" as const, subdomain: "acme", authorization: "Basic dGVzdA==" };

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
  return new Response(JSON.stringify(body), { status });
}

describe("toGorgiasTicket", () => {
  it("writes one internal note with the summary, the link and the transcript", () => {
    const ticket = toGorgiasTicket(request(), 7);
    expect(ticket).toMatchObject({
      subject: "Refund for order #1001",
      channel: "api",
      via: "api",
      from_agent: true,
      status: "open",
      customer: { email: "ana@example.com", name: "Ana" },
      tags: [{ name: HAY_TICKET_TAG }],
    });
    const [note] = ticket.messages as Array<Record<string, unknown>>;
    expect(note).toMatchObject({
      channel: "internal-note",
      via: "internal-note",
      from_agent: true,
      public: false,
      sender: { id: 7 },
    });
    expect(note.body_text).toContain("The customer wants a refund");
    expect(note.body_text).toContain("https://app.hay.chat/conversations/c1");
    expect(note.body_text).toContain("Ana: my mug arrived broken");
  });

  it("maps the prefilled team, priority and tags, and drops what Gorgias would refuse", () => {
    const ticket = toGorgiasTicket(
      request({
        fields: { team_id: "11", priority: "high", tags: "VIP, after hours", unknown: "x" },
      }),
      7,
    );
    expect(ticket.assignee_team).toEqual({ id: 11 });
    expect(ticket.priority).toBe("high");
    expect(ticket.tags).toEqual([
      { name: HAY_TICKET_TAG },
      { name: "VIP" },
      { name: "after hours" },
    ]);
    expect(ticket).not.toHaveProperty("unknown");

    const odd = toGorgiasTicket(request({ fields: { team_id: "billing", priority: "asap" } }), 7);
    expect(odd.assignee_team).toBeUndefined();
    expect(odd.priority).toBeUndefined();
  });

  it("keeps the phone in the note when there is no email", () => {
    const ticket = toGorgiasTicket(
      request({ requester: { name: "Ana", phone: "+351 912 345 678" } }),
      7,
    );
    expect(ticket.customer).toBeUndefined();
    const [note] = ticket.messages as Array<{ body_text: string }>;
    expect(note.body_text).toContain("Phone: +351 912 345 678");
  });
});

describe("readTicketForm", () => {
  it("offers the account's teams, the priorities and tags", async () => {
    const fetchImpl = vi.fn(async () => reply(200, { data: [{ id: 11, name: "Billing" }] }));
    const form = await readTicketForm(connection, fetchImpl as unknown as typeof fetch);
    expect(fetchImpl).toHaveBeenCalledWith(
      "https://acme.gorgias.com/api/teams?limit=100",
      expect.anything(),
    );
    expect(form.ok && form.fields.map((f) => f.key)).toEqual(["team_id", "priority", "tags"]);
    expect(form.ok && form.fields[0].options).toEqual([{ value: "11", label: "Billing" }]);
  });

  it("reports rejected credentials as NOT_CONNECTED", async () => {
    const fetchImpl = vi.fn(async () => reply(401, {}));
    expect(await readTicketForm(connection, fetchImpl as unknown as typeof fetch)).toMatchObject({
      ok: false,
      code: "NOT_CONNECTED",
    });
  });
});

describe("createTicket", () => {
  it("writes the note as the API user and returns the ticket link", async () => {
    const calls: Array<{ url: string; method?: string; body?: string }> = [];
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({
        url: String(url),
        method: init?.method,
        body: init?.body as string | undefined,
      });
      return String(url).endsWith("/api/users/0") ? reply(200, { id: 7 }) : reply(201, { id: 555 });
    });
    const result = await createTicket(connection, request(), fetchImpl as unknown as typeof fetch);
    expect(result).toEqual({
      ok: true,
      ticketId: "555",
      ticketUrl: "https://acme.gorgias.com/app/ticket/555",
    });
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      "GET https://acme.gorgias.com/api/users/0",
      "POST https://acme.gorgias.com/api/tickets",
    ]);
    expect(JSON.parse(calls[1].body ?? "{}").messages[0].sender).toEqual({ id: 7 });
  });

  it("reports a refused ticket as INVALID_FIELDS", async () => {
    const fetchImpl = vi.fn(async (url: string | URL | Request) =>
      String(url).endsWith("/api/users/0")
        ? reply(200, { id: 7 })
        : reply(400, { error: { msg: "bad team" } }),
    );
    const result = await createTicket(connection, request(), fetchImpl as unknown as typeof fetch);
    expect(result).toMatchObject({ ok: false, code: "INVALID_FIELDS" });
  });

  it("reports an outage or a network failure as PROVIDER_ERROR", async () => {
    const down = vi.fn(async () => reply(503, {}));
    expect(
      await createTicket(connection, request(), down as unknown as typeof fetch),
    ).toMatchObject({
      ok: false,
      code: "PROVIDER_ERROR",
    });
    const offline = vi.fn(async () => {
      throw new Error("ECONNRESET");
    });
    expect(
      await createTicket(connection, request(), offline as unknown as typeof fetch),
    ).toMatchObject({
      ok: false,
      code: "PROVIDER_ERROR",
      message: "Gorgias could not be reached",
    });
  });
});
