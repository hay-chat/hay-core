import { describe, expect, it } from "vitest";
import { eventTimeMs, messageText, parseMessageContent } from "./events.js";

/** The `content` example from TikTok's `im_receive_msg` schema, as a text message. */
const textContent = JSON.stringify({
  from: "shopper",
  to: "acme",
  unique_identifier: "uid-1",
  from_user: { id: "uid-1", role: "personal_account" },
  to_user: { id: "biz-1", role: "business_account" },
  conversation_id: "conv-1",
  message_id: "msg-1",
  timestamp: 1701090879815,
  text: { body: "Where is my order?" },
  type: "text",
  scene_type: 0,
  is_follower: true,
  message_tag: { source: "APP" },
});

describe("parseMessageContent", () => {
  it("parses a text message", () => {
    expect(parseMessageContent(textContent)).toEqual({
      conversationId: "conv-1",
      messageId: "msg-1",
      type: "text",
      timestamp: 1701090879815,
      fromUsername: "shopper",
      toUsername: "acme",
      uniqueIdentifier: "uid-1",
      senderRole: "personal_account",
      text: "Where is my order?",
      postUrl: undefined,
      autoMessageType: undefined,
      source: "APP",
      isFollower: true,
    });
  });

  it.each([
    ["a non-string", { conversation_id: "conv-1" }],
    ["malformed JSON", "{not json"],
    ["a JSON array", "[]"],
    ["content with no message id", JSON.stringify({ conversation_id: "c", type: "text" })],
    ["content with no conversation id", JSON.stringify({ message_id: "m", type: "text" })],
    // `im_receive_msg_eu` content: no message at all.
    ["EEA content", JSON.stringify({ to: "acme", timestamp: 1701090879815 })],
  ])("returns null for %s", (_name, content) => {
    expect(parseMessageContent(content)).toBeNull();
  });
});

describe("messageText", () => {
  const base = { conversationId: "conv-1", messageId: "msg-1" };

  it("returns the body of a text message", () => {
    expect(messageText({ ...base, type: "text", text: "Hi" }, "Customer")).toBe("Hi");
  });

  it("describes media Hay.chat cannot show", () => {
    expect(messageText({ ...base, type: "image" }, "Customer")).toBe(
      "[Customer sent a photo that Hay.chat can't show yet]",
    );
    expect(messageText({ ...base, type: "video" }, "Store")).toBe(
      "[Store sent a video that Hay.chat can't show yet]",
    );
  });

  it("includes the link of a shared post", () => {
    expect(
      messageText({ ...base, type: "share_post", postUrl: "https://www.tiktok.com/embed/1" }, "Customer"),
    ).toBe("[Customer shared a TikTok post: https://www.tiktok.com/embed/1]");
    expect(messageText({ ...base, type: "share_post" }, "Customer")).toBe(
      "[Customer shared a TikTok post]",
    );
  });

  it("has nothing to store for reactions, unknown types and empty text", () => {
    expect(messageText({ ...base, type: "reaction" }, "Customer")).toBeNull();
    expect(messageText({ ...base, type: "something_new" }, "Customer")).toBeNull();
    expect(messageText({ ...base, type: "text" }, "Customer")).toBeNull();
  });
});

describe("eventTimeMs", () => {
  const now = Date.UTC(2026, 11, 7);
  it.each([
    ["milliseconds", Date.UTC(2026, 11, 6), Date.UTC(2026, 11, 6)],
    ["seconds", Date.UTC(2026, 11, 6) / 1000, Date.UTC(2026, 11, 6)],
    ["missing", undefined, now],
    ["not a number", "1765000000", now],
    ["NaN", Number.NaN, now],
    ["zero", 0, now],
    ["before 2016", Date.UTC(2010, 0, 1), now],
    ["more than an hour ahead", now + 2 * 60 * 60 * 1000, now],
  ])("handles %s", (_label, value, expected) => {
    expect(eventTimeMs(value, now)).toBe(expected);
  });
});
