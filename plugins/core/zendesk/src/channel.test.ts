import crypto from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  channelWebhookUrl,
  ensureChannel,
  removeChannel,
  TRIGGER_TITLE,
  triggerPayload,
  WEBHOOK_NAME,
} from "./channel-setup";
import { deliver, ticketIdOf } from "./deliver";
import { HAY_TICKET_TAG } from "./tickets";
import {
  commentsToForward,
  customerIdentity,
  handleWebhook,
  verifySignature,
  type ChannelRuntime,
  type ReceiveInput,
} from "./webhook";

const creds = { subdomain: "acme", email: "admin@acme.test", apiToken: "token" };
const SECRET = "dGhlLXNpZ25pbmctc2VjcmV0";
const NOW = Date.parse("2026-12-17T12:00:00Z");
const API_USER = 900;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status });
}

function sign(timestamp: string, rawBody: string, secret = SECRET): string {
  return crypto
    .createHmac("sha256", secret)
    .update(timestamp + rawBody)
    .digest("base64");
}

/** A fetch that answers by "METHOD path" prefix and records every call. */
function fakeZendesk(routes: Record<string, () => Response>) {
  const calls: Array<{ method: string; path: string; body?: unknown }> = [];
  const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const path = String(url).replace("https://acme.zendesk.com/api/v2", "");
    const method = init?.method ?? "GET";
    calls.push({ method, path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const key = Object.keys(routes).find((route) => `${method} ${path}`.startsWith(route));
    if (!key) throw new Error(`unexpected ${method} ${path}`);
    return routes[key]();
  });
  return { fetchImpl: fetchImpl as unknown as typeof fetch, calls };
}

describe("verifySignature", () => {
  const ts = "2026-12-17T11:59:30Z";
  const raw = '{"ticket_id":"42"}';

  it("accepts Zendesk's base64 HMAC of timestamp + body", () => {
    expect(verifySignature(SECRET, raw, ts, sign(ts, raw), NOW)).toEqual({ ok: true });
  });

  it("refuses a wrong secret, a changed body, missing headers and an old timestamp", () => {
    expect(verifySignature(SECRET, raw, ts, sign(ts, raw, "other"), NOW)).toMatchObject({
      reason: "signature_mismatch",
    });
    expect(verifySignature(SECRET, '{"ticket_id":"43"}', ts, sign(ts, raw), NOW)).toMatchObject({
      reason: "signature_mismatch",
    });
    expect(verifySignature(SECRET, raw, undefined, sign(ts, raw), NOW)).toMatchObject({
      reason: "missing_signature_headers",
    });
    const old = "2026-12-17T11:00:00Z";
    expect(verifySignature(SECRET, raw, old, sign(old, raw), NOW)).toMatchObject({
      reason: "stale_timestamp",
    });
  });
});

describe("commentsToForward", () => {
  it("keeps recent public comments not written by the API user, oldest first", () => {
    const comments = [
      { id: 5, public: true, author_id: 1, created_at: "2026-12-17T11:59:00Z" },
      { id: 4, public: true, author_id: API_USER, created_at: "2026-12-17T11:58:00Z" },
      { id: 3, public: false, author_id: 2, created_at: "2026-12-17T11:57:00Z" },
      { id: 2, public: true, author_id: 1, created_at: "2026-12-17T11:56:00Z" },
      { id: 1, public: true, author_id: 1, created_at: "2026-12-16T09:00:00Z" },
    ];
    expect(commentsToForward(comments, API_USER).map((comment) => comment.id)).toEqual([2, 5]);
  });
});

describe("customerIdentity", () => {
  it("uses the requester's email, lowercased, else their Zendesk id", () => {
    expect(customerIdentity({ email: " Ana@Example.com " }, 7)).toBe("ana@example.com");
    expect(customerIdentity({ email: null }, 7)).toBe("zendesk:7");
  });
});

describe("handleWebhook", () => {
  const channel: ChannelRuntime = { creds, signingSecret: SECRET, apiUserId: API_USER };
  const ts = "2026-12-17T11:59:59Z";

  function call(body: unknown, routes: Record<string, () => Response>) {
    const raw = JSON.stringify(body);
    const received: ReceiveInput[] = [];
    const { fetchImpl, calls } = fakeZendesk(routes);
    const reply = handleWebhook(
      {
        rawBody: raw,
        headers: {
          "x-zendesk-webhook-signature": sign(ts, raw),
          "x-zendesk-webhook-signature-timestamp": ts,
        },
        body,
      },
      {
        getChannel: () => channel,
        receive: async (input) => {
          received.push(input);
        },
        fetchImpl,
        now: () => NOW,
      },
    );
    return { reply, received, calls };
  }

  const ticket = {
    ticket: { id: 42, subject: "Where is my order?", requester_id: 7, tags: [] },
    users: [{ id: 7, name: "Ana", email: "Ana@Example.com", role: "end-user", verified: true }],
  };

  it("forwards an end user's comment as a customer message on the ticket's conversation", async () => {
    const { reply, received } = call(
      { ticket_id: "42" },
      {
        "GET /tickets/42.json": () => json(200, ticket),
        "GET /tickets/42/comments.json": () =>
          json(200, {
            comments: [
              {
                id: 1001,
                public: true,
                author_id: 7,
                plain_body: "My order hasn't arrived",
                created_at: "2026-12-17T11:59:00Z",
              },
            ],
            users: [{ id: 7, role: "end-user" }],
          }),
      },
    );
    expect(await reply).toEqual({ status: 200, body: { received: true, forwarded: 1 } });
    expect(received).toEqual([
      {
        from: "ana@example.com",
        content: "My order hasn't arrived",
        channel: "zendesk",
        senderType: "customer",
        externalConversationId: "42",
        title: "Where is my order?",
        metadata: {
          mid: "1001",
          email: "Ana@Example.com",
          profileName: "Ana",
          zendeskUserId: 7,
          zendeskTicketId: 42,
        },
      },
    ]);
  });

  it.each([
    ["an unverified requester", { verified: false }, {}, null],
    ["a ticket with a CC", { verified: true }, { email_cc_ids: [5] }, null],
    ["a ticket with a collaborator", { verified: true }, { collaborator_ids: [5] }, null],
    ["a ticket with a follower", { verified: true }, { follower_ids: [5] }, null],
    [
      "a verified requester and no copies",
      { verified: true },
      { email_cc_ids: [], collaborator_ids: [], follower_ids: [] },
      "Ana@Example.com",
    ],
  ])("sends the identity email for %s only when attested", async (_label, user, extra, email) => {
    const { reply, received } = call(
      { ticket_id: "42" },
      {
        "GET /tickets/42.json": () =>
          json(200, {
            ticket: { ...ticket.ticket, ...extra },
            users: [{ ...ticket.users[0], ...user }],
          }),
        "GET /tickets/42/comments.json": () =>
          json(200, {
            comments: [
              {
                id: 1001,
                public: true,
                author_id: 7,
                plain_body: "Hello",
                created_at: "2026-12-17T11:59:00Z",
              },
            ],
            users: [{ id: 7, role: "end-user" }],
          }),
      },
    );
    await reply;
    expect(received[0].from).toBe("ana@example.com");
    expect(received[0].metadata.email).toBe(email);
  });

  it("does not forward a comment from an end user who is not the requester", async () => {
    const { reply, received } = call(
      { ticket_id: "42" },
      {
        "GET /tickets/42.json": () => json(200, ticket),
        "GET /tickets/42/comments.json": () =>
          json(200, {
            comments: [
              {
                id: 1002,
                public: true,
                author_id: 8,
                plain_body: "Send it to my address instead",
                created_at: "2026-12-17T11:59:00Z",
              },
            ],
            users: [{ id: 8, role: "end-user" }],
          }),
      },
    );
    expect(await reply).toEqual({ status: 200, body: { received: true, forwarded: 0 } });
    expect(received).toEqual([]);
  });

  it("forwards an agent's comment as a human agent and skips the AI's own", async () => {
    const { reply, received } = call(
      { ticket_id: 42 },
      {
        "GET /tickets/42.json": () => json(200, ticket),
        "GET /tickets/42/comments.json": () =>
          json(200, {
            comments: [
              {
                id: 1003,
                public: true,
                author_id: 55,
                plain_body: "I'll take it from here",
                created_at: "2026-12-17T11:59:00Z",
              },
              {
                id: 1002,
                public: true,
                author_id: API_USER,
                plain_body: "AI reply",
                created_at: "2026-12-17T11:58:00Z",
              },
            ],
            users: [
              { id: 55, role: "agent" },
              { id: API_USER, role: "admin" },
            ],
          }),
      },
    );
    expect((await reply).status).toBe(200);
    expect(received.map((input) => [input.metadata.mid, input.senderType])).toEqual([
      ["1003", "human_agent"],
    ]);
  });

  it("ignores Hay.chat's own hand-off tickets", async () => {
    const { reply, received, calls } = call(
      { ticket_id: "42" },
      {
        "GET /tickets/42.json": () =>
          json(200, { ...ticket, ticket: { ...ticket.ticket, tags: [HAY_TICKET_TAG] } }),
      },
    );
    expect((await reply).body).toEqual({ received: true, ignored: "handoff_ticket" });
    expect(received).toEqual([]);
    expect(calls).toHaveLength(1);
  });

  it("refuses an unsigned call without reading Zendesk", async () => {
    const received: ReceiveInput[] = [];
    const { fetchImpl, calls } = fakeZendesk({});
    const reply = await handleWebhook(
      { rawBody: '{"ticket_id":"42"}', headers: {}, body: { ticket_id: "42" } },
      { getChannel: () => channel, receive: async (i) => void received.push(i), fetchImpl },
    );
    expect(reply.status).toBe(401);
    expect(calls).toEqual([]);
  });

  it("answers 503 while the channel is not set up", async () => {
    const reply = await handleWebhook(
      { rawBody: "{}", headers: {}, body: {} },
      { getChannel: () => null, receive: async () => undefined },
    );
    expect(reply.status).toBe(503);
  });
});

describe("deliver", () => {
  const request = {
    content: "Your order ships tomorrow.",
    messageId: "m1",
    conversationMetadata: { zendesk: { conversationId: "42" } },
  };

  it("adds a public comment and returns the comment id", async () => {
    const { fetchImpl, calls } = fakeZendesk({
      "PUT /tickets/42.json": () =>
        json(200, { ticket: { id: 42 }, audit: { events: [{ id: 2001, type: "Comment" }] } }),
    });
    expect(await deliver(creds, request, fetchImpl)).toEqual({
      status: 200,
      body: { success: true, providerMessageId: "2001" },
    });
    expect(calls[0].body).toEqual({
      ticket: { comment: { body: "Your order ships tomorrow.", public: true } },
    });
  });

  it("asks core to retry on 429 and gives up on a closed ticket", async () => {
    const limited = fakeZendesk({
      "PUT /tickets/42.json": () =>
        new Response("slow down", { status: 429, headers: { "retry-after": "30" } }),
    });
    expect(await deliver(creds, request, limited.fetchImpl)).toMatchObject({
      status: 429,
      retryAfter: 30,
    });
    const closed = fakeZendesk({ "PUT /tickets/42.json": () => json(422, { error: "closed" }) });
    expect(await deliver(creds, request, closed.fetchImpl)).toEqual({
      status: 200,
      body: { success: false, error: "zendesk_422" },
    });
  });

  it("does nothing without a ticket id or before setup", async () => {
    expect(ticketIdOf({ zendesk: { conversationId: "not-a-ticket" } })).toBeNull();
    expect((await deliver(creds, { content: "x" })).body.error).toBe("missing_zendesk_ticket_id");
    expect((await deliver(null, request)).status).toBe(503);
  });
});

describe("channel setup", () => {
  const url = "https://api.hay.chat/v1/plugins/zendesk/webhook?organizationId=org-1";

  it("builds the webhook URL only for a public https server", () => {
    expect(channelWebhookUrl("https://api.hay.chat/", "zendesk", "org-1")).toBe(url);
    expect(channelWebhookUrl("http://api.hay.chat", "zendesk", "org-1")).toBeNull();
    expect(channelWebhookUrl("https://localhost:3001", "zendesk", "org-1")).toBeNull();
    expect(channelWebhookUrl(undefined, "zendesk", "org-1")).toBeNull();
  });

  it("creates the webhook and trigger when they are missing", async () => {
    const { fetchImpl, calls } = fakeZendesk({
      "GET /webhooks?": () => json(200, { webhooks: [] }),
      "POST /webhooks": () => json(201, { webhook: { id: "01WH" } }),
      "GET /triggers/search.json": () => json(200, { triggers: [] }),
      "POST /triggers.json": () => json(201, { trigger: { id: 77 } }),
      "GET /webhooks/01WH/signing_secret": () =>
        json(200, { signing_secret: { algorithm: "SHA256", secret: SECRET } }),
    });
    expect(await ensureChannel(creds, url, fetchImpl)).toEqual({
      webhookId: "01WH",
      triggerId: "77",
      signingSecret: SECRET,
    });
    const webhook = calls.find((c) => c.method === "POST" && c.path === "/webhooks");
    expect(webhook?.body).toMatchObject({
      webhook: { name: WEBHOOK_NAME, endpoint: url, subscriptions: ["conditional_ticket_events"] },
    });
    const trigger = calls.find((c) => c.path === "/triggers.json");
    expect(trigger?.body).toEqual({ trigger: triggerPayload("01WH") });
  });

  it("reuses an existing webhook and trigger", async () => {
    const { fetchImpl, calls } = fakeZendesk({
      "GET /webhooks?": () =>
        json(200, {
          webhooks: [
            { id: "01OTHER", endpoint: "https://elsewhere.test/hook" },
            { id: "01WH", endpoint: url },
          ],
        }),
      "GET /triggers/search.json": () =>
        json(200, {
          triggers: [
            {
              id: 77,
              title: TRIGGER_TITLE,
              active: true,
              actions: [{ field: "notification_webhook", value: ["01WH", "{}"] }],
            },
          ],
        }),
      "GET /webhooks/01WH/signing_secret": () => json(200, { signing_secret: { secret: SECRET } }),
    });
    await ensureChannel(creds, url, fetchImpl);
    expect(calls.filter((c) => c.method !== "GET")).toEqual([]);
  });

  it("removes the trigger before the webhook", async () => {
    const { fetchImpl, calls } = fakeZendesk({
      "GET /webhooks?": () => json(200, { webhooks: [{ id: "01WH", endpoint: url }] }),
      "GET /triggers/search.json": () =>
        json(200, {
          triggers: [
            { id: 77, actions: [{ field: "notification_webhook", value: ["01WH", "{}"] }] },
          ],
        }),
      "DELETE /triggers/77.json": () => new Response(null, { status: 204 }),
      "DELETE /webhooks/01WH": () => new Response(null, { status: 204 }),
    });
    expect(await removeChannel(creds, url, fetchImpl)).toEqual({ webhooks: 1, triggers: 1 });
    expect(calls.filter((c) => c.method === "DELETE").map((c) => c.path)).toEqual([
      "/triggers/77.json",
      "/webhooks/01WH",
    ]);
  });
});

describe("zendesk client", () => {
  it("refuses a subdomain that is not one DNS label, before any request", async () => {
    const { zendesk } = await import("./client");
    const fetchImpl = vi.fn();
    for (const subdomain of ["internal.host/#", "a.b", "", "x@y"]) {
      await expect(
        zendesk({ ...creds, subdomain }, fetchImpl as never, "GET", "/users/me.json"),
      ).rejects.toThrow("subdomain");
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
