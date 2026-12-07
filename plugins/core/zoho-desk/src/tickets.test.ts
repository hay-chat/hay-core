import { describe, expect, it, vi } from "vitest";
import type { TicketCreateRequest } from "@hay/plugin-sdk";
import { contactFor, createTicket, readTicketForm, toZohoDeskTicket } from "./tickets";

const connection = { deskUrl: "https://desk.zoho.com", accessToken: "tok" };

function request(overrides: Partial<TicketCreateRequest> = {}): TicketCreateRequest {
  return {
    subject: "Refund for order #1001",
    summary: "The customer wants a refund for a damaged mug.",
    transcript: "Ana: my mug arrived broken\nAgent: I'm sorry to hear that",
    requester: { name: "Ana Lima", email: "ana@example.com" },
    fields: {},
    conversation: { id: "c1", url: "https://app.hay.chat/conversations/c1", channel: "web" },
    ...overrides,
  };
}

function reply(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status });
}

const departments = {
  data: [
    { id: "10", name: "Sales", isDefault: false },
    { id: "11", name: "Support", isDefault: true },
  ],
};

describe("toZohoDeskTicket", () => {
  it("opens a chat ticket whose description is the conversation", () => {
    expect(toZohoDeskTicket(request(), "11")).toEqual({
      subject: "Refund for order #1001",
      departmentId: "11",
      description: "Ana: my mug arrived broken\nAgent: I'm sorry to hear that",
      channel: "Chat",
      contact: { firstName: "Ana", lastName: "Lima", email: "ana@example.com" },
      email: "ana@example.com",
    });
  });

  it("maps the prefilled fields and drops values Zoho Desk would refuse", () => {
    const ticket = toZohoDeskTicket(
      request({ fields: { priority: "Urgent", classification: "Problem", category: " Billing " } }),
      "11",
    );
    expect(ticket.priority).toBeUndefined();
    expect(ticket.classification).toBe("Problem");
    expect(ticket.category).toBe("Billing");
    expect(toZohoDeskTicket(request({ fields: { priority: "High" } }), "11").priority).toBe("High");
  });

  it("gives a phone-only requester a last name, as Zoho Desk requires", () => {
    expect(contactFor({ phone: "+351 912 345 678" })).toEqual({
      lastName: "+351 912 345 678",
      phone: "+351 912 345 678",
    });
    expect(contactFor({ email: "bo@x.com" })).toEqual({ lastName: "bo", email: "bo@x.com" });
  });
});

describe("readTicketForm", () => {
  it("offers the enabled departments, priority, classification and category", async () => {
    const fetchImpl = vi.fn(async () => reply(200, departments));
    const form = await readTicketForm(connection, fetchImpl as unknown as typeof fetch);
    expect(form.ok).toBe(true);
    if (!form.ok) return;
    expect(form.fields.map((f) => f.key)).toEqual([
      "departmentId",
      "priority",
      "classification",
      "category",
    ]);
    expect(form.fields[0].options).toEqual([
      { value: "10", label: "Sales" },
      { value: "11", label: "Support" },
    ]);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://desk.zoho.com/api/v1/departments?isEnabled=true&limit=200");
    expect((init.headers as Record<string, string>).Authorization).toBe("Zoho-oauthtoken tok");
  });

  it("reports a rejected token as NOT_CONNECTED", async () => {
    const fetchImpl = vi.fn(async () => reply(401, { errorCode: "INVALID_OAUTH" }));
    const form = await readTicketForm(connection, fetchImpl as unknown as typeof fetch);
    expect(form).toMatchObject({ ok: false, code: "NOT_CONNECTED" });
  });
});

describe("createTicket", () => {
  it("creates the ticket in the default department, then adds the summary as a private comment", async () => {
    const calls: { url: string; body: unknown }[] = [];
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const path = String(url);
      calls.push({ url: path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (path.includes("/departments")) return reply(200, departments);
      if (path.endsWith("/comments")) return reply(200, { id: "5" });
      return reply(200, { id: "77", ticketNumber: "1002", webUrl: "https://desk.zoho.com/t/77" });
    });
    const result = await createTicket(connection, request(), {
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(result).toEqual({ ok: true, ticketId: "1002", ticketUrl: "https://desk.zoho.com/t/77" });
    expect((calls[1].body as { departmentId: string }).departmentId).toBe("11");
    expect(calls[2].url).toBe("https://desk.zoho.com/api/v1/tickets/77/comments");
    const comment = calls[2].body as { content: string; isPublic: boolean };
    expect(comment.isPublic).toBe(false);
    expect(comment.content).toContain("The customer wants a refund");
    expect(comment.content).toContain("Email: ana@example.com");
    expect(comment.content).toContain("https://app.hay.chat/conversations/c1");
  });

  it("uses a prefilled department without listing them, or the configured one by name", async () => {
    const urls: string[] = [];
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      urls.push(String(url));
      if (String(url).includes("/departments")) return reply(200, departments);
      return reply(200, { id: "77", ticketNumber: "1" });
    });
    await createTicket(connection, request({ fields: { departmentId: "10" } }), {
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(urls.some((u) => u.includes("/departments"))).toBe(false);

    const bodies: unknown[] = [];
    const named = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).includes("/departments")) return reply(200, departments);
      bodies.push(JSON.parse(String(init?.body)));
      return reply(200, { id: "77", ticketNumber: "1" });
    });
    await createTicket(connection, request(), {
      defaultDepartment: "sales",
      fetchImpl: named as unknown as typeof fetch,
    });
    expect((bodies[0] as { departmentId: string }).departmentId).toBe("10");
  });

  it("still reports the ticket when the comment fails, and says so", async () => {
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      if (String(url).includes("/departments")) return reply(200, departments);
      return String(url).endsWith("/comments") ? reply(500, {}) : reply(200, { id: "77", ticketNumber: "9" });
    });
    const onCommentFailed = vi.fn();
    const result = await createTicket(connection, request(), {
      onCommentFailed,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(result).toEqual({ ok: true, ticketId: "9" });
    expect(onCommentFailed).toHaveBeenCalledWith("77", expect.any(Error));
  });

  it("maps a validation error to INVALID_FIELDS, no department to INVALID_FIELDS, an outage to PROVIDER_ERROR", async () => {
    const invalid = vi.fn(async (url: string | URL | Request) =>
      String(url).includes("/departments")
        ? reply(200, departments)
        : reply(422, {
            errorCode: "INVALID_DATA",
            message: "Invalid",
            errors: [{ fieldName: "/departmentId", errorType: "invalid" }],
          }),
    );
    const refused = await createTicket(connection, request(), {
      fetchImpl: invalid as unknown as typeof fetch,
    });
    expect(refused).toMatchObject({ ok: false, code: "INVALID_FIELDS" });
    expect(refused.ok ? "" : refused.message).toContain("/departmentId");

    const empty = vi.fn(async () => new Response(null, { status: 204 }));
    expect(
      await createTicket(connection, request(), { fetchImpl: empty as unknown as typeof fetch }),
    ).toMatchObject({ ok: false, code: "INVALID_FIELDS" });

    const down = vi.fn(async () => {
      throw new Error("ECONNRESET");
    });
    expect(
      await createTicket(connection, request(), { fetchImpl: down as unknown as typeof fetch }),
    ).toMatchObject({ ok: false, code: "PROVIDER_ERROR" });
  });
});
