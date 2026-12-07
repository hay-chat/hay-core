import { describe, expect, it, vi } from "vitest";
import type { Request } from "express";
import { deliverHandler, splitText, type TikTokConnection } from "./deliver.js";
import { TIKTOK_CODE, TikTokApiError } from "./tiktok-client.js";
import { fakeResponse, logger } from "./test/helpers.js";

const connected: TikTokConnection = { accessToken: "token-1", businessId: "biz-1" };

function sender(...results: Array<string | null | Error>) {
  const queue = [...results];
  let n = 0;
  return vi.fn(async (..._args: [string, string, string, string]) => {
    const next = queue.length ? queue.shift() : `msg-${++n}`;
    if (next instanceof Error) throw next;
    return next ?? null;
  });
}

async function deliver(
  sendText: ReturnType<typeof sender>,
  body: Record<string, unknown>,
  connection: TikTokConnection | null = connected,
) {
  const { response, out } = fakeResponse();
  await deliverHandler(
    { body: { to: "tiktok:conv+1=", messageId: "m1", conversationId: "c1", ...body } } as Request,
    response,
    { client: { sendText }, getConnection: () => connection, logger },
  );
  return out;
}

const refusal = (code: number) => new TikTokApiError("refused", 200, code, "req-1");

describe("deliverHandler", () => {
  it("sends the reply to the TikTok conversation and returns TikTok's message id", async () => {
    const sendText = sender("msg-77");
    const out = await deliver(sendText, { content: "Your order ships today." });

    expect(out).toEqual({ statusCode: 200, body: { success: true, providerMessageId: "msg-77" } });
    expect(sendText).toHaveBeenCalledTimes(1);
    expect(sendText).toHaveBeenCalledWith("biz-1", "conv+1=", "Your order ships today.", "token-1");
  });

  it("sends a reply longer than 6,000 characters as several messages", async () => {
    const sendText = sender("msg-1", "msg-2");
    const long = `${"a".repeat(5000)} ${"b".repeat(5000)}`;
    const out = await deliver(sendText, { content: long });

    expect(out.body).toEqual({ success: true, providerMessageId: "msg-2" });
    expect(sendText.mock.calls.map((call) => call[2])).toEqual(["a".repeat(5000), "b".repeat(5000)]);
  });

  it("answers 503 while TikTok is not connected", async () => {
    const sendText = sender();
    const out = await deliver(sendText, { content: "Hi" }, null);
    expect(out.statusCode).toBe(503);
    expect(sendText).not.toHaveBeenCalled();
  });

  it("answers 400 when there is nothing to send", async () => {
    const out = await deliver(sender(), { content: "  " });
    expect(out).toEqual({ statusCode: 400, body: { success: false, error: "empty_message" } });
  });

  it.each([
    ["a bare conversation id", "conv+1="],
    ["another channel's address", "instagram:123"],
    ["an empty TikTok address", "tiktok:"],
  ])("refuses %s as recipient", async (_label, to) => {
    const sendText = sender();
    const out = await deliver(sendText, { to, content: "Hi" });
    expect(out).toEqual({ statusCode: 400, body: { success: false, error: "invalid_recipient" } });
    expect(sendText).not.toHaveBeenCalled();
  });

  it("counts a send TikTok confirmed without a message id as delivered", async () => {
    const out = await deliver(sender(null), { content: "Hi" });
    expect(out).toEqual({ statusCode: 200, body: { success: true, providerMessageId: undefined } });
  });

  it("reports an attachment-only message as unsupported", async () => {
    const sendText = sender();
    const out = await deliver(sendText, {
      content: "",
      attachments: [{ name: "label.png", type: "image/png", url: "https://api.hay.test/m/1" }],
    });
    expect(out).toEqual({
      statusCode: 200,
      body: { success: false, error: "attachment_type_not_supported" },
    });
    expect(sendText).not.toHaveBeenCalled();
  });

  it.each([
    [TIKTOK_CODE.MESSAGE_BLOCKED, "messaging_window_closed"],
    [TIKTOK_CODE.INVALID_ACCESS_TOKEN, "token_invalid"],
    [TIKTOK_CODE.NO_PERMISSION, "no_permission"],
    [TIKTOK_CODE.NOT_FOUND, "conversation_not_found"],
    [TIKTOK_CODE.INVALID_PARAMETER, "tiktok_40002"],
  ])("does not retry TikTok code %i (%s)", async (code, reason) => {
    const out = await deliver(sender(refusal(code)), { content: "Hi" });
    expect(out).toEqual({ statusCode: 200, body: { success: false, error: reason } });
  });

  it.each([
    ["TikTok's throttling code", refusal(TIKTOK_CODE.RATE_LIMITED)],
    ["an HTTP 429 without a code", new TikTokApiError("Too Many Requests", 429)],
  ])("answers 429 on %s, so core retries later", async (_name, error) => {
    const out = await deliver(sender(error), { content: "Hi" });
    expect(out).toEqual({ statusCode: 429, body: { success: false, error: "rate_limited" } });
  });

  it.each([
    ["a TikTok system error", refusal(TIKTOK_CODE.SYSTEM_ERROR)],
    [
      "a connection that was never made",
      new TikTokApiError("TikTok API network error: refused", 0, undefined, undefined, true),
    ],
  ])("answers 503 on %s: nothing was sent, core retries", async (_name, error) => {
    const out = await deliver(sender(error), { content: "Hi" });
    expect(out).toEqual({ statusCode: 503, body: { success: false, error: "tiktok_unavailable" } });
  });

  it.each([
    ["a timeout or dropped connection", new TikTokApiError("TikTok API network error: reset", 0)],
    ["an HTTP 502 without a TikTok code", new TikTokApiError("Bad Gateway", 502)],
  ])("answers a final 500 on %s: the message may have gone out", async (_name, error) => {
    const out = await deliver(sender(error), { content: "Hi" });
    expect(out).toEqual({
      statusCode: 500,
      body: { success: false, error: "delivery_unconfirmed" },
    });
  });

  it("answers a stable error code, never the exception text, on an unexpected error", async () => {
    const out = await deliver(sender(new Error("boom: token=abc")), { content: "Hi" });
    expect(out).toEqual({ statusCode: 500, body: { success: false, error: "internal_error" } });
  });

  it("never retries once part of a long reply has been sent", async () => {
    const sendText = sender("msg-1", refusal(TIKTOK_CODE.RATE_LIMITED));
    const out = await deliver(sendText, { content: `${"a".repeat(5000)} ${"b".repeat(5000)}` });
    expect(out).toEqual({
      statusCode: 200,
      body: { success: false, error: "partial_delivery", providerMessageId: "msg-1" },
    });
  });
});

describe("splitText", () => {
  it("keeps a short reply whole", () => {
    expect(splitText("Hello there")).toEqual(["Hello there"]);
  });

  it("prefers a paragraph break and never exceeds the limit", () => {
    const chunks = splitText("first paragraph\n\nsecond paragraph here", 24);
    expect(chunks).toEqual(["first paragraph", "second paragraph here"]);
    expect(chunks.every((chunk) => chunk.length <= 24)).toBe(true);
  });

  it("cuts mid-word when there is no boundary to break at", () => {
    expect(splitText("x".repeat(25), 10)).toEqual(["x".repeat(10), "x".repeat(10), "x".repeat(5)]);
  });

  it("never cuts an emoji in half", () => {
    const text = "x".repeat(9) + "😀" + "y".repeat(5);
    const chunks = splitText(text, 10);
    expect(chunks[0]).toBe("x".repeat(9));
    expect(chunks[1].startsWith("😀")).toBe(true);
    expect(chunks.join("")).toBe(text);
  });
});
