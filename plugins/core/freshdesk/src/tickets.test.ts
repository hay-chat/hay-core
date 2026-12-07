import { describe, expect, it, vi } from "vitest";
import type { TicketCreateRequest } from "@hay/plugin-sdk";
import {
  createTicket,
  HANDOFF_DESCRIPTION,
  HAY_TICKET_TAG,
  readTicketForm,
  toFreshdeskTicket,
} from "./tickets";

const creds = { subdomain: "acme", apiKey: "key" };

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

describe("toFreshdeskTicket", () => {
  it("opens a chat ticket whose customer-visible description is a neutral line", () => {
    const ticket = toFreshdeskTicket(request());
    expect(ticket).toMatchObject({
      subject: "Refund for order #1001",
      email: "ana@example.com",
      name: "Ana",
      status: 2,
      priority: 2,
      source: 7,
      tags: [HAY_TICKET_TAG],
    });
    expect(ticket.description).toBe(HANDOFF_DESCRIPTION);
    expect(ticket.description).not.toContain("mug");
  });

  it("maps the prefilled fields and drops values Freshdesk would refuse", () => {
    const ticket = toFreshdeskTicket(
      request({
        fields: {
          group_id: "6733",
          priority: "9",
          type: "Problem",
          tags: "VIP, after_hours",
          custom_cf_order: "1001",
          custom_cf_gift: true,
          custom_cf_empty: "",
          unknown: "ignored",
        },
      }),
    );
    expect(ticket.group_id).toBe(6733);
    expect(ticket.priority).toBe(2);
    expect(ticket.type).toBe("Problem");
    expect(ticket.tags).toEqual([HAY_TICKET_TAG, "vip", "after_hours"]);
    expect(ticket.custom_fields).toEqual({ cf_order: "1001", cf_gift: true });
    expect(ticket).not.toHaveProperty("unknown");
  });

  it("names a phone-only requester, as Freshdesk requires", () => {
    const ticket = toFreshdeskTicket(request({ requester: { phone: "+351 912 345 678" } }));
    expect(ticket.email).toBeUndefined();
    expect(ticket.phone).toBe("+351 912 345 678");
    expect(ticket.name).toBe("+351 912 345 678");
  });
});

describe("readTicketForm", () => {
  it("offers groups, priority, type, tags and the account's custom fields", async () => {
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      const path = String(url);
      if (path.includes("/groups")) return reply(200, [{ id: 1, name: "Support" }]);
      return reply(200, [
        { type: "default_ticket_type", name: "ticket_type", choices: ["Question", "Problem"] },
        { type: "default_status", name: "status", choices: { Open: [2] } },
        {
          type: "custom_dropdown",
          name: "cf_reason",
          label: "Reason",
          choices: ["Refund", "Other"],
        },
        { type: "custom_checkbox", name: "cf_vip", label: "VIP" },
        { type: "custom_date", name: "cf_when", label: "When" },
      ]);
    });
    const form = await readTicketForm(creds, fetchImpl as unknown as typeof fetch);
    expect(form.ok).toBe(true);
    if (!form.ok) return;
    expect(form.fields.map((f) => f.key)).toEqual([
      "group_id",
      "priority",
      "type",
      "tags",
      "custom_cf_reason",
      "custom_cf_vip",
    ]);
    expect(form.fields[0].options).toEqual([{ value: "1", label: "Support" }]);
    expect(form.fields[4]).toMatchObject({ type: "select", label: "Reason" });
    const auth = (fetchImpl.mock.calls[0][1] as RequestInit).headers as Record<string, string>;
    expect(auth.Authorization).toBe(`Basic ${Buffer.from("key:X").toString("base64")}`);
  });

  it("reports a rejected key as NOT_CONNECTED", async () => {
    const fetchImpl = vi.fn(async () => reply(401, { code: "invalid_credentials" }));
    const form = await readTicketForm(creds, fetchImpl as unknown as typeof fetch);
    expect(form).toMatchObject({ ok: false, code: "NOT_CONNECTED" });
  });
});

describe("createTicket", () => {
  it("creates the ticket, then adds the summary and transcript as a private note", async () => {
    const calls: { url: string; body: unknown }[] = [];
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
      return String(url).endsWith("/notes") ? reply(201, { id: 5 }) : reply(201, { id: 77 });
    });
    const result = await createTicket(
      creds,
      request(),
      undefined,
      fetchImpl as unknown as typeof fetch,
    );
    expect(result).toEqual({
      ok: true,
      ticketId: "77",
      ticketUrl: "https://acme.freshdesk.com/a/tickets/77",
    });
    expect(calls[1].url).toBe("https://acme.freshdesk.com/api/v2/tickets/77/notes");
    const note = calls[1].body as { body: string; private: boolean };
    expect(note.private).toBe(true);
    expect(note.body).toContain("The customer wants a refund");
    expect(note.body).toContain("Email: ana@example.com");
    expect(note.body).toContain("https://app.hay.chat/conversations/c1");
    expect(note.body).toContain("Ana: my mug arrived broken<br>Agent: I'm sorry to hear that");
  });

  it("still reports the ticket when the note fails, and says so", async () => {
    const fetchImpl = vi.fn(async (url: string | URL | Request) =>
      String(url).endsWith("/notes") ? reply(500, {}) : reply(201, { id: 77 }),
    );
    const onNoteFailed = vi.fn();
    const result = await createTicket(
      creds,
      request(),
      onNoteFailed,
      fetchImpl as unknown as typeof fetch,
    );
    expect(result).toMatchObject({ ok: true, ticketId: "77" });
    expect(onNoteFailed).toHaveBeenCalledWith("77", expect.any(Error));
  });

  it("maps a validation error to INVALID_FIELDS", async () => {
    const fetchImpl = vi.fn(async () =>
      reply(400, {
        description: "Validation failed",
        errors: [{ field: "group_id", message: "There is no group matching the given group_id" }],
      }),
    );
    const result = await createTicket(
      creds,
      request(),
      undefined,
      fetchImpl as unknown as typeof fetch,
    );
    expect(result).toMatchObject({ ok: false, code: "INVALID_FIELDS" });
    expect(result.ok ? "" : result.message).toContain("group_id");
  });

  it("maps an outage to PROVIDER_ERROR", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error("ECONNRESET");
    });
    const result = await createTicket(
      creds,
      request(),
      undefined,
      fetchImpl as unknown as typeof fetch,
    );
    expect(result).toMatchObject({ ok: false, code: "PROVIDER_ERROR" });
  });
});
