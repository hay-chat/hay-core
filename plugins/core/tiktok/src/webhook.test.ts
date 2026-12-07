import { describe, expect, it, vi } from "vitest";
import type { Request } from "express";
import { webhookHandler, type MessageReceiver } from "./webhook.js";
import { fakeResponse, logger } from "./test/helpers.js";

const BUSINESS_ID = "b1d2f34d-5b6c-78fb-91c2-cd345678912b";
const APP_ID = "7043848340043202562";
/** The handler's clock: ten minutes after the sample message was written. */
const MESSAGE_MS = 1701090879815;
const NOW_MS = MESSAGE_MS + 10 * 60 * 1000;
const WINDOW_MS = 48 * 60 * 60 * 1000;

function content(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    from: "shopper",
    to: "acme",
    unique_identifier: "uid-1",
    from_user: { id: "uid-1", role: "personal_account" },
    to_user: { id: BUSINESS_ID, role: "business_account" },
    conversation_id: "conv+1=",
    message_id: "msg-1",
    timestamp: 1701090879815,
    text: { body: "Where is my order?" },
    type: "text",
    scene_type: 0,
    is_follower: true,
    message_tag: { source: "APP" },
    ...overrides,
  });
}

function event(name: string, eventContent: string, overrides: Record<string, unknown> = {}) {
  return {
    client_key: APP_ID,
    event: name,
    create_time: 1701090882,
    user_openid: BUSINESS_ID,
    content: eventContent,
    ...overrides,
  };
}

function receiver(result: Record<string, unknown> = {}) {
  const mutation = vi.fn(async (_procedure: string, _input: Record<string, unknown>) => ({
    messageId: "hay-msg-1",
    conversationId: "hay-conv-1",
    deduped: false,
    ...result,
  }));
  return { api: { mutation } as unknown as MessageReceiver, mutation };
}

async function deliverEvent(
  body: unknown,
  api: MessageReceiver,
  headers: Record<string, string> = { "x-hay-webhook-verified": "true" },
) {
  const { response, out } = fakeResponse();
  await webhookHandler({ headers, body } as unknown as Request, response, {
    api,
    getAppId: () => APP_ID,
    getBusinessId: () => BUSINESS_ID,
    logger,
    now: () => NOW_MS,
  });
  return out;
}

describe("webhookHandler — trust", () => {
  it("rejects a request Core did not verify", async () => {
    const { api, mutation } = receiver();
    const out = await deliverEvent(event("im_receive_msg", content()), api, {});
    expect(out.statusCode).toBe(403);
    expect(mutation).not.toHaveBeenCalled();
  });

  it("ignores an event addressed to another developer app", async () => {
    const { api, mutation } = receiver();
    const out = await deliverEvent(
      event("im_receive_msg", content(), { client_key: "another-app" }),
      api,
    );
    expect(out).toEqual({
      statusCode: 200,
      body: { received: true, outcome: "ignored", reason: "other_app" },
    });
    expect(mutation).not.toHaveBeenCalled();
  });

  it("ignores an event for a TikTok account other than the connected one", async () => {
    const { api, mutation } = receiver();
    const out = await deliverEvent(
      event("im_receive_msg", content(), { user_openid: "someone-else" }),
      api,
    );
    expect(out).toEqual({
      statusCode: 200,
      body: { received: true, outcome: "ignored", reason: "other_account" },
    });
    expect(mutation).not.toHaveBeenCalled();
  });
});

describe("webhookHandler — reply window", () => {
  const windowFor = async (eventContent: string, overrides: Record<string, unknown> = {}) => {
    const { api, mutation } = receiver();
    await deliverEvent(event("im_receive_msg", eventContent, overrides), api);
    return (mutation.mock.calls[0][1] as { replyWindowExpiresAt: string }).replyWindowExpiresAt;
  };

  it("reads a message timestamp in seconds as well as milliseconds", async () => {
    expect(await windowFor(content({ timestamp: Math.floor(MESSAGE_MS / 1000) }))).toBe(
      new Date(Math.floor(MESSAGE_MS / 1000) * 1000 + WINDOW_MS).toISOString(),
    );
  });

  it("falls back to the event's create_time (seconds) when the message has no timestamp", async () => {
    expect(await windowFor(content({ timestamp: undefined }), { create_time: 1701090882 })).toBe(
      new Date(1701090882000 + WINDOW_MS).toISOString(),
    );
  });

  it.each([
    ["a far-future timestamp", 9_999_999_999_999],
    ["a timestamp before TikTok messaging existed", 1000],
    ["a negative timestamp", -5],
    ["a string timestamp", "1701090879815"],
  ])("uses the delivery time for %s", async (_label, timestamp) => {
    expect(
      await windowFor(content({ timestamp }), { create_time: undefined }),
    ).toBe(new Date(NOW_MS + WINDOW_MS).toISOString());
  });
});

describe("webhookHandler — customer messages (im_receive_msg)", () => {
  it("forwards a text message with the reply window and the provider message id", async () => {
    const { api, mutation } = receiver();
    const out = await deliverEvent(event("im_receive_msg", content()), api);

    expect(out).toEqual({ statusCode: 200, body: { received: true, outcome: "processed" } });
    expect(mutation).toHaveBeenCalledTimes(1);
    expect(mutation).toHaveBeenCalledWith("messages.receive", {
      from: "tiktok:conv+1=",
      content: "Where is my order?",
      channel: "tiktok",
      senderType: "customer",
      // 48 hours after the customer's message.
      replyWindowExpiresAt: new Date(1701090879815 + 48 * 60 * 60 * 1000).toISOString(),
      metadata: {
        mid: "msg-1",
        conversationId: "conv+1=",
        businessId: BUSINESS_ID,
        timestamp: 1701090879815,
        messageType: "text",
        uniqueIdentifier: "uid-1",
        username: "shopper",
        profileName: "@shopper",
        isFollower: true,
      },
    });
  });

  it("reports a redelivered message as a duplicate without failing", async () => {
    const { api } = receiver({ messageId: null, deduped: true });
    const out = await deliverEvent(event("im_receive_msg", content()), api);
    expect(out).toEqual({ statusCode: 200, body: { received: true, outcome: "duplicate" } });
  });

  it("stores a placeholder line for a photo", async () => {
    const { api, mutation } = receiver();
    await deliverEvent(
      event("im_receive_msg", content({ type: "image", text: undefined, image: { media_id: "m" } })),
      api,
    );
    expect(mutation.mock.calls[0][1]).toMatchObject({
      content: "[Customer sent a photo that Hay.chat can't show yet]",
      metadata: { messageType: "image" },
    });
  });

  it.each([
    ["a reaction", content({ type: "reaction", text: undefined })],
    ["an empty text", content({ text: { body: "   " } })],
    ["a message sent by the business account", content({ from_user: { role: "business_account" } })],
  ])("ignores %s", async (_name, eventContent) => {
    const { api, mutation } = receiver();
    const out = await deliverEvent(event("im_receive_msg", eventContent), api);
    expect(out).toEqual({ statusCode: 200, body: { received: true, outcome: "ignored" } });
    expect(mutation).not.toHaveBeenCalled();
  });

  it("acknowledges content it cannot parse instead of asking for a retry", async () => {
    const { api, mutation } = receiver();
    const out = await deliverEvent(event("im_receive_msg", "{not json"), api);
    expect(out).toEqual({
      statusCode: 200,
      body: { received: true, outcome: "ignored", reason: "invalid_content" },
    });
    expect(mutation).not.toHaveBeenCalled();
  });

  // Core's router answers TikTok 200 before forwarding, so this 500 does not
  // make TikTok redeliver today (README, "Core support still needed").
  it("answers 500 when Hay.chat cannot store the message", async () => {
    const api = {
      mutation: vi.fn(async () => {
        throw new Error("Plugin API call failed: 503");
      }),
    } as unknown as MessageReceiver;
    const out = await deliverEvent(event("im_receive_msg", content()), api);
    expect(out.statusCode).toBe(500);
  });
});

describe("webhookHandler — events without a message", () => {
  it.each([
    // A user in the EEA, Switzerland or the UK wrote; TikTok withholds the message.
    ["im_receive_msg_eu", JSON.stringify({ to: "acme", timestamp: 1701090879815 })],
    ["im_referral_msg", content({ referral: { source: "short_link" } })],
    ["im_mark_read_msg", content()],
    ["im_auto_message_config_update", "{}"],
  ])("acknowledges and ignores %s", async (name, eventContent) => {
    const { api, mutation } = receiver();
    const out = await deliverEvent(event(name, eventContent), api);
    expect(out).toEqual({
      statusCode: 200,
      body: { received: true, outcome: "ignored", reason: "event_not_handled" },
    });
    expect(mutation).not.toHaveBeenCalled();
  });
});

describe("webhookHandler — the account's own messages (im_send_msg)", () => {
  const sent = (overrides: Record<string, unknown>) =>
    content({
      from: "acme",
      to: "shopper",
      from_user: { id: BUSINESS_ID, role: "business_account" },
      to_user: { id: "uid-1", role: "personal_account" },
      message_id: "msg-2",
      text: { body: "It ships today." },
      ...overrides,
    });

  it("stores a reply typed in the TikTok app as a human message", async () => {
    const { api, mutation } = receiver();
    const out = await deliverEvent(event("im_send_msg", sent({})), api);

    expect(out).toEqual({ statusCode: 200, body: { received: true, outcome: "processed" } });
    expect(mutation).toHaveBeenCalledWith("messages.receive", {
      from: "tiktok:conv+1=",
      content: "It ships today.",
      channel: "tiktok",
      senderType: "human_agent",
      metadata: {
        mid: "msg-2",
        conversationId: "conv+1=",
        businessId: BUSINESS_ID,
        timestamp: 1701090879815,
        messageType: "text",
        uniqueIdentifier: "uid-1",
        echo: true,
        source: "tiktok_app",
      },
    });
  });

  it.each([
    ["Hay.chat's own reply (sent through the API)", sent({ message_tag: { source: "API" } })],
    ["a TikTok welcome message", sent({ auto_message_type: "WELCOME_MESSAGE" })],
    ["a TikTok bot message", sent({ message_tag: { source: "OTHERS" } })],
    ["a message with no source", sent({ message_tag: undefined })],
  ])("ignores %s", async (_name, eventContent) => {
    const { api, mutation } = receiver();
    const out = await deliverEvent(event("im_send_msg", eventContent), api);
    expect(out).toEqual({ statusCode: 200, body: { received: true, outcome: "ignored" } });
    expect(mutation).not.toHaveBeenCalled();
  });
});
