import { describe, expect, it, vi } from "vitest";
import { MAX_MESSAGE_AGE_SECONDS, SECRET_HEADER, secretMatches, webhookHandler } from "./webhook.js";
import type { MessageReceiver } from "./plugin-api.js";
import { fakeLogger, fakeResponse } from "./test/fakes.js";

const SECRET = "a".repeat(64);
const logger = fakeLogger();
/** The clock the handler sees: one minute after the sample message was sent. */
const MESSAGE_DATE = 1765000000;
const NOW_MS = (MESSAGE_DATE + 60) * 1000;

function privateMessage(overrides: Record<string, unknown> = {}) {
  return {
    update_id: 1000,
    message: {
      message_id: 55,
      date: MESSAGE_DATE,
      from: { id: 42, is_bot: false, first_name: "Ana", last_name: "Silva", username: "ana", language_code: "pt-br" },
      chat: { id: 42, type: "private" },
      text: "Where is my order?",
      ...overrides,
    },
  };
}

async function post(
  body: unknown,
  {
    secret = SECRET,
    configured = true,
    receiver = { receive: vi.fn(async () => ({ deduped: false })) } as MessageReceiver,
  }: { secret?: string | null; configured?: boolean; receiver?: MessageReceiver } = {},
) {
  const { response, out } = fakeResponse();
  await webhookHandler(
    { body, headers: secret === null ? {} : { [SECRET_HEADER]: secret } },
    response,
    {
      getSecret: () => (configured ? SECRET : null),
      getBotId: () => (configured ? "123456" : null),
      receiver,
      logger,
      now: () => NOW_MS,
    },
  );
  return { out, receiver };
}

describe("secretMatches", () => {
  it("accepts only the exact secret and rejects missing, shorter or different values", () => {
    expect(secretMatches(SECRET, SECRET)).toBe(true);
    expect(secretMatches(SECRET, undefined)).toBe(false);
    expect(secretMatches(SECRET, "short")).toBe(false);
    expect(secretMatches(SECRET, "b".repeat(64))).toBe(false);
  });
});

describe("Telegram inbound webhook", () => {
  it("forwards a private text message to Hay.chat, deduped by bot + update id", async () => {
    const { out, receiver } = await post(privateMessage());
    expect(out).toMatchObject({ statusCode: 200, body: { received: true, deduped: false } });
    expect(receiver.receive).toHaveBeenCalledWith({
      from: "telegram:42",
      content: "Where is my order?",
      channel: "telegram",
      senderType: "customer",
      metadata: expect.objectContaining({
        mid: "123456:1000",
        telegramMessageId: 55,
        telegramChatId: 42,
        profileName: "Ana Silva",
        username: "ana",
        languageCode: "pt-br",
      }),
    });
  });

  it("acknowledges a redelivered update that core already saw", async () => {
    const receiver = { receive: vi.fn(async () => ({ deduped: true })) };
    const { out } = await post(privateMessage(), { receiver });
    expect(out).toMatchObject({ statusCode: 200, body: { deduped: true } });
  });

  it("rejects a request without the secret header", async () => {
    const { out, receiver } = await post(privateMessage(), { secret: null });
    expect(out.statusCode).toBe(401);
    expect(receiver.receive).not.toHaveBeenCalled();
  });

  it("rejects a request with the wrong secret", async () => {
    const { out, receiver } = await post(privateMessage(), { secret: "b".repeat(64) });
    expect(out.statusCode).toBe(401);
    expect(receiver.receive).not.toHaveBeenCalled();
  });

  it("answers 503 while the bot token is not configured, so Telegram retries", async () => {
    const { out } = await post(privateMessage(), { configured: false });
    expect(out.statusCode).toBe(503);
  });

  it("answers an unauthenticated request 401 even while not configured, logged at debug", async () => {
    const quiet = fakeLogger();
    const { response, out } = fakeResponse();
    await webhookHandler({ body: privateMessage(), headers: {} }, response, {
      getSecret: () => null,
      getBotId: () => null,
      receiver: { receive: vi.fn() },
      logger: quiet,
    });
    expect(out.statusCode).toBe(401);
    expect(quiet.warn).not.toHaveBeenCalled();
    expect(quiet.debug).toHaveBeenCalled();
  });

  it("forwards a message sent just inside the age limit", async () => {
    const { receiver } = await post(
      privateMessage({ date: NOW_MS / 1000 - MAX_MESSAGE_AGE_SECONDS + 1 }),
    );
    expect(receiver.receive).toHaveBeenCalled();
  });

  it("forwards a command followed by a question", async () => {
    const { receiver } = await post(privateMessage({ text: "/help where is order 4127?" }));
    expect(receiver.receive).toHaveBeenCalledWith(
      expect.objectContaining({ content: "/help where is order 4127?" }),
    );
  });

  it("uses the caption of a photo, marked as media", async () => {
    const { receiver } = await post(
      privateMessage({ text: undefined, photo: [{ file_id: "x" }], caption: "Is this damaged?" }),
    );
    expect(receiver.receive).toHaveBeenCalledWith(
      expect.objectContaining({
        content: "[Customer sent a photo]\nIs this damaged?",
        metadata: expect.objectContaining({ mediaPlaceholder: true }),
      }),
    );
  });

  it("still forwards a voice note without text, so the customer gets an answer", async () => {
    const { receiver } = await post(privateMessage({ text: undefined, voice: { file_id: "v" } }));
    expect(receiver.receive).toHaveBeenCalledWith(
      expect.objectContaining({ content: "[Customer sent a voice message]" }),
    );
  });

  it.each([
    ["group chats", privateMessage({ chat: { id: -100, type: "group" } })],
    ["supergroups", privateMessage({ chat: { id: -100, type: "supergroup" } })],
    ["channels", privateMessage({ chat: { id: -100, type: "channel" } })],
    ["other bots", privateMessage({ from: { id: 9, is_bot: true, first_name: "Bot" } })],
    ["edited messages", { update_id: 5, edited_message: privateMessage().message }],
    ["callback queries", { update_id: 6, callback_query: { id: "q" } }],
    ["empty messages", privateMessage({ text: "   " })],
    ["updates without an id", { message: privateMessage().message }],
    ["messages older than five minutes", privateMessage({ date: MESSAGE_DATE - MAX_MESSAGE_AGE_SECONDS })],
    ["/start", privateMessage({ text: "/start" })],
    ["/start with a deep-link payload", privateMessage({ text: "/start promo_summer" })],
    ["/start addressed to the bot", privateMessage({ text: "/start@shop_bot" })],
    ["a bare command", privateMessage({ text: "/help" })],
    ["a bare command addressed to the bot", privateMessage({ text: "/menu@shop_bot " })],
  ])("acknowledges and drops %s", async (_label, body) => {
    const { out, receiver } = await post(body);
    expect(out.statusCode).toBe(200);
    expect(out.body).toMatchObject({ received: true, ignored: expect.any(String) });
    expect(receiver.receive).not.toHaveBeenCalled();
  });

  it("answers 500 when core fails, so Telegram retries the update", async () => {
    const receiver = {
      receive: vi.fn(async () => {
        throw new Error("Plugin API call failed: 500");
      }),
    };
    const { out } = await post(privateMessage(), { receiver });
    expect(out.statusCode).toBe(500);
  });
});
