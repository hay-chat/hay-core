import { describe, expect, it, vi } from "vitest";
import type { TicketCreateRequest } from "@hay/plugin-sdk";
import {
  conversationUrl,
  createTicket,
  HAY_HANDOFF_TAG,
  handoffNote,
  readTicketForm,
} from "./tickets";

const creds = { accessToken: "tok", region: "us" as const };

function request(overrides: Partial<TicketCreateRequest> = {}): TicketCreateRequest {
  return {
    subject: "Reembolso do pedido #1001",
    summary: "The customer wants a refund for a damaged mug.",
    transcript: "Ana: my mug arrived broken\nAgent: I'm sorry <to> hear that",
    requester: { name: "Ana", email: "Ana@Example.com" },
    fields: {},
    conversation: { id: "c1", url: "https://app.hay.chat/conversations/c1", channel: "web" },
    ...overrides,
  };
}

function reply(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status });
}

interface Call {
  method: string;
  url: string;
  body: Record<string, unknown> | undefined;
}

/** A fetch stub answering by "METHOD path"; records every call in order. */
function intercomStub(
  answers: Record<string, (body: Record<string, unknown> | undefined) => Response>,
) {
  const calls: Call[] = [];
  const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const parsed = new URL(String(url));
    const body = init?.body
      ? (JSON.parse(String(init.body)) as Record<string, unknown>)
      : undefined;
    calls.push({ method, url: String(url), body });
    const answer = answers[`${method} ${parsed.pathname}`];
    return answer
      ? answer(body)
      : reply(404, { errors: [{ code: "not_found", message: "Not found" }] });
  });
  return { calls, fetchImpl: fetchImpl as unknown as typeof fetch };
}

const happy = {
  "GET /me": () => reply(200, { type: "admin", id: "991" }),
  "POST /contacts/search": () =>
    reply(200, {
      data: [
        { id: "lead1", role: "lead" },
        { id: "user1", role: "user" },
      ],
    }),
  "POST /conversations": () => reply(200, { type: "user_message", conversation_id: "777" }),
  "POST /conversations/777/reply": () => reply(200, {}),
  "POST /conversations/777/parts": () => reply(200, {}),
  "POST /tags": (body: Record<string, unknown> | undefined) =>
    reply(200, { id: `t-${body?.name}`, name: body?.name }),
  "POST /conversations/777/tags": () => reply(200, {}),
};

describe("handoffNote", () => {
  it("writes the summary, how to reach the customer, the link and the escaped transcript", () => {
    const note = handoffNote(request());
    expect(note).toContain("<p>The customer wants a refund for a damaged mug.</p>");
    expect(note).toContain("<p>Customer: Ana · Email: Ana@Example.com</p>");
    expect(note).toContain(
      "<p>Conversation in Hay.chat: https://app.hay.chat/conversations/c1</p>",
    );
    expect(note).toContain("<p>Agent: I'm sorry &lt;to&gt; hear that</p>");
  });
});

describe("readTicketForm", () => {
  it("offers the workspace's teams, teammates with a seat and tags", async () => {
    const { fetchImpl } = intercomStub({
      "GET /teams": () => reply(200, { teams: [{ id: 5, name: "Support" }] }),
      "GET /admins": () =>
        reply(200, {
          admins: [
            { id: 1, name: "Maria", has_inbox_seat: true },
            { id: 2, name: "Viewer", has_inbox_seat: false },
          ],
        }),
    });
    const form = await readTicketForm(creds, fetchImpl);
    expect(form).toEqual({
      ok: true,
      fields: [
        {
          key: "team_id",
          label: "Team",
          type: "select",
          options: [{ value: "5", label: "Support" }],
        },
        {
          key: "admin_id",
          label: "Teammate",
          type: "select",
          description: "Assign to one teammate instead of the whole team.",
          options: [{ value: "1", label: "Maria" }],
        },
        expect.objectContaining({ key: "tags", type: "text" }),
      ],
    });
  });

  it("reports a rejected token as NOT_CONNECTED", async () => {
    const { fetchImpl } = intercomStub({
      "GET /teams": () =>
        reply(401, { errors: [{ code: "unauthorized", message: "Access Token Invalid" }] }),
      "GET /admins": () => reply(401, {}),
    });
    expect(await readTicketForm(creds, fetchImpl)).toMatchObject({
      ok: false,
      code: "NOT_CONNECTED",
    });
  });
});

describe("createTicket", () => {
  it("opens the conversation as the customer, then notes, assigns and tags it", async () => {
    const { calls, fetchImpl } = intercomStub(happy);
    const result = await createTicket(
      creds,
      request({ fields: { team_id: "5", admin_id: "", tags: "VIP, refund" } }),
      fetchImpl,
    );
    expect(result).toEqual({ ok: true, ticketId: "777" });

    const search = calls.find((c) => c.url.endsWith("/contacts/search"));
    expect(search?.body).toEqual({
      query: { field: "email", operator: "=", value: "ana@example.com" },
    });
    // The user wins over a lead with the same email.
    expect(calls.find((c) => c.url.endsWith("/conversations"))?.body).toEqual({
      from: { type: "user", id: "user1" },
      body: "Reembolso do pedido #1001",
    });
    const note = calls.find((c) => c.url.endsWith("/777/reply"));
    expect(note?.body).toMatchObject({ message_type: "note", type: "admin", admin_id: "991" });
    const parts = calls.filter((c) => c.url.endsWith("/777/parts"));
    expect(parts.map((c) => c.body)).toEqual([
      { message_type: "assignment", type: "team", admin_id: "991", assignee_id: "5" },
    ]);
    expect(
      calls.filter((c) => c.url.endsWith("/tags") && !c.url.includes("777")).map((c) => c.body),
    ).toEqual([{ name: HAY_HANDOFF_TAG }, { name: "VIP" }, { name: "refund" }]);
    expect(calls.every((c) => c.url.startsWith("https://api.intercom.io/"))).toBe(true);
  });

  it("creates a lead with the phone when Intercom does not know the customer, on the EU host", async () => {
    const { calls, fetchImpl } = intercomStub({
      ...happy,
      "POST /contacts/search": () => reply(200, { data: [] }),
      "POST /contacts": (body) => reply(200, { id: "new1", role: "lead", ...body }),
    });
    const result = await createTicket(
      { accessToken: "tok", region: "eu" },
      request({ requester: { name: "Ana", phone: "+351 912 345 678" } }),
      fetchImpl,
    );
    expect(result).toEqual({ ok: true, ticketId: "777" });
    expect(calls.find((c) => c.url === "https://api.eu.intercom.io/contacts")?.body).toEqual({
      role: "lead",
      phone: "+351 912 345 678",
      name: "Ana",
    });
    expect(calls.find((c) => c.url.endsWith("/conversations"))?.body).toMatchObject({
      from: { type: "lead", id: "new1" },
    });
  });

  it("still succeeds when a step after opening the conversation fails, and reports it", async () => {
    const { fetchImpl } = intercomStub({
      ...happy,
      "POST /conversations/777/parts": () =>
        reply(404, { errors: [{ code: "not_found", message: "Team Not Found" }] }),
    });
    const warnings: string[] = [];
    const result = await createTicket(
      creds,
      request({ fields: { team_id: "999" } }),
      fetchImpl,
      (step, message) => warnings.push(`${step}: ${message}`),
    );
    expect(result).toEqual({ ok: true, ticketId: "777" });
    expect(warnings).toEqual(["assign team: Team Not Found"]);
  });

  it("maps failures before the conversation exists", async () => {
    const unauthorized = intercomStub({ ...happy, "GET /me": () => reply(401, {}) });
    expect(await createTicket(creds, request(), unauthorized.fetchImpl)).toMatchObject({
      ok: false,
      code: "NOT_CONNECTED",
    });

    const refused = intercomStub({
      ...happy,
      "POST /conversations": () =>
        reply(422, { errors: [{ code: "parameter_invalid", message: "Body is blank" }] }),
    });
    expect(await createTicket(creds, request(), refused.fetchImpl)).toEqual({
      ok: false,
      code: "INVALID_FIELDS",
      message: "Intercom refused the hand-off: Body is blank",
    });

    const down = intercomStub({ ...happy, "POST /conversations": () => reply(503, {}) });
    expect(await createTicket(creds, request(), down.fetchImpl)).toMatchObject({
      ok: false,
      code: "PROVIDER_ERROR",
    });
  });

  it("returns the inbox link when Intercom names the workspace", async () => {
    const { fetchImpl } = intercomStub({
      ...happy,
      "GET /me": () => reply(200, { type: "admin", id: "991", app: { id_code: "abc123" } }),
    });
    expect(await createTicket(creds, request(), fetchImpl)).toEqual({
      ok: true,
      ticketId: "777",
      ticketUrl: "https://app.intercom.com/a/inbox/abc123/inbox/shared/all/conversation/777",
    });
    expect(conversationUrl("eu", "abc123", "1")).toMatch(/^https:\/\/app\.eu\.intercom\.com\//);
    expect(conversationUrl("us", null, "1")).toBeNull();
  });

  it("sends every request with a timeout, so a hung Intercom fails instead of stalling", async () => {
    const signals: (AbortSignal | null | undefined)[] = [];
    const { fetchImpl } = intercomStub(happy);
    const spy = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      signals.push(init?.signal);
      return fetchImpl(url, init);
    });
    await createTicket(creds, request(), spy as unknown as typeof fetch);
    expect(signals.length).toBeGreaterThan(0);
    expect(signals.every((signal) => signal instanceof AbortSignal)).toBe(true);

    const hung = vi.fn(async () => {
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    });
    expect(await createTicket(creds, request(), hung as unknown as typeof fetch)).toMatchObject({
      ok: false,
      code: "PROVIDER_ERROR",
    });
  });

  it("refuses a requester with neither email nor phone without calling Intercom", async () => {
    const { calls, fetchImpl } = intercomStub(happy);
    const result = await createTicket(creds, request({ requester: { name: "Ana" } }), fetchImpl);
    expect(result).toMatchObject({ ok: false, code: "INVALID_FIELDS" });
    expect(calls).toHaveLength(0);
  });
});
