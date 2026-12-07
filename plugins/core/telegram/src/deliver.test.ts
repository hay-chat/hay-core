import { describe, expect, it, vi } from "vitest";
import { DELIVERY_BUDGET_MS, PART_SPACING_MS, chatIdFrom, deliverHandler } from "./deliver.js";
import { TelegramApi } from "./telegram-api.js";
import { telegramHtmlToPlain } from "./format.js";
import { botApiStub, fail, fakeLogger, fakeResponse, ok, type BotReply } from "./test/fakes.js";

const TOKEN = "123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11";
const logger = fakeLogger();

const sent = (id: number) => ok({ message_id: id, chat: { id: 42 } });

async function deliver(
  body: Record<string, unknown>,
  replies: BotReply[],
  { configured = true } = {},
) {
  const { fetchImpl, calls } = botApiStub({ sendMessage: replies });
  const api = new TelegramApi(TOKEN, fetchImpl);
  // A fake clock that only moves when the handler waits.
  let clock = 0;
  const sleep = vi.fn(async (ms: number) => {
    clock += ms;
  });
  const { response, out } = fakeResponse();
  await deliverHandler(
    { body: { to: "telegram:42", messageId: "m1", conversationId: "c1", ...body }, headers: {} },
    response,
    { getApi: () => (configured ? api : null), logger, sleep, now: () => clock },
  );
  return { out, calls, sleep, elapsed: clock };
}

describe("Telegram /deliver", () => {
  it("sends the reply as Telegram HTML and returns the message id", async () => {
    const { out, calls } = await deliver({ content: "Your order **shipped** & is on its way" }, [
      sent(7),
    ]);
    expect(calls[0].body).toEqual({
      chat_id: "42",
      text: "Your order <b>shipped</b> &amp; is on its way",
      parse_mode: "HTML",
    });
    expect(out).toMatchObject({
      statusCode: 200,
      body: { success: true, providerMessageId: "42:7" },
    });
  });

  it("splits a reply longer than 4096 characters into several messages, spaced out", async () => {
    const paragraph = "x".repeat(3000);
    const { out, calls, sleep } = await deliver({ content: `${paragraph}\n\n${paragraph}` }, [
      sent(1),
      sent(2),
    ]);
    expect(calls).toHaveLength(2);
    expect(calls.every((call) => String(call.body.text).length <= 4096)).toBe(true);
    expect(sleep).toHaveBeenCalledWith(PART_SPACING_MS);
    expect(out.body).toEqual({ success: true, providerMessageId: "42:2" });
  });

  it("keeps a code block that spans two parts readable in both", async () => {
    const code = Array.from({ length: 400 }, (_, i) => `line ${i} of the tracking log`).join("\n");
    const { out, calls } = await deliver({ content: "```text\n" + code + "\n```" }, [
      sent(1),
      sent(2),
      sent(3),
    ]);
    expect(out.body).toMatchObject({ success: true });
    for (const call of calls) {
      const text = String(call.body.text);
      // The limit counts characters after entities parsing: the text without tags.
      expect(telegramHtmlToPlain(text).length).toBeLessThanOrEqual(4096);
      expect(text.startsWith('<pre><code class="language-text">')).toBe(true);
      expect(text.endsWith("</code></pre>")).toBe(true);
    }
  });

  it("resends as plain text when Telegram cannot parse the formatting", async () => {
    const { out, calls } = await deliver({ content: "**Hi** [site](https://s.test)" }, [
      fail(400, "Bad Request: can't parse entities: unsupported start tag"),
      sent(3),
    ]);
    expect(calls[1].body).toEqual({ chat_id: "42", text: "Hi site (https://s.test)" });
    expect(out.body).toEqual({ success: true, providerMessageId: "42:3" });
  });

  it("waits out a short flood-control pause and retries once", async () => {
    const { out, sleep } = await deliver({ content: "hi" }, [
      fail(429, "Too Many Requests: retry after 2", 2),
      sent(4),
    ]);
    expect(sleep).toHaveBeenCalledWith(2000);
    expect(out.body).toEqual({ success: true, providerMessageId: "42:4" });
  });

  it("hands a long flood-control pause back to core as a retryable 429", async () => {
    const { out, sleep } = await deliver({ content: "hi" }, [
      fail(429, "Too Many Requests: retry after 30", 30),
    ]);
    expect(sleep).not.toHaveBeenCalled();
    expect(out.statusCode).toBe(429);
    expect(out.headers["Retry-After"]).toBe("30");
    expect(out.body).toEqual({ success: false, error: "rate_limited", retryAfter: 30 });
  });

  it("reports a revoked bot token without a retry", async () => {
    const { out } = await deliver({ content: "hi" }, [fail(401, "Unauthorized")]);
    expect(out).toMatchObject({ statusCode: 200, body: { success: false, error: "bot_token_invalid" } });
  });

  it("reports a customer who blocked the bot without a retry", async () => {
    const { out } = await deliver({ content: "hi" }, [
      fail(403, "Forbidden: bot was blocked by the user"),
    ]);
    expect(out).toMatchObject({ statusCode: 200, body: { success: false, error: "bot_blocked" } });
  });

  it("reports an unknown chat without a retry", async () => {
    const { out } = await deliver({ content: "hi" }, [fail(400, "Bad Request: chat not found")]);
    expect(out).toMatchObject({ statusCode: 200, body: { success: false, error: "telegram_400" } });
  });

  it("does not retry a Telegram server error: the message may have been sent", async () => {
    const { out } = await deliver({ content: "hi" }, [fail(502, "Bad Gateway")]);
    expect(out).toMatchObject({
      statusCode: 500,
      body: { success: false, error: "delivery_unconfirmed" },
    });
  });

  it("does not retry a network error that may have sent the message", async () => {
    const { out } = await deliver({ content: "hi" }, [{ networkError: "socket hang up" }]);
    expect(out).toMatchObject({ statusCode: 500, body: { error: "delivery_unconfirmed" } });
  });

  it("does not retry a call that timed out", async () => {
    const { out } = await deliver({ content: "hi" }, [{ timeout: true }]);
    expect(out).toMatchObject({ statusCode: 500, body: { error: "delivery_unconfirmed" } });
  });

  it("lets core retry when Telegram could not be reached at all", async () => {
    const { out } = await deliver({ content: "hi" }, [
      { networkError: "fetch failed", code: "ECONNREFUSED" },
    ]);
    expect(out).toMatchObject({
      statusCode: 503,
      body: { success: false, error: "telegram_unreachable" },
    });
  });

  it("waits out flood control on a later part instead of reporting a partial delivery", async () => {
    const paragraph = "x".repeat(3000);
    const { out, sleep } = await deliver({ content: `${paragraph}\n\n${paragraph}` }, [
      sent(1),
      fail(429, "Too Many Requests: retry after 8", 8),
      sent(2),
    ]);
    expect(sleep).toHaveBeenCalledWith(8000);
    expect(out.body).toEqual({ success: true, providerMessageId: "42:2" });
  });

  it("stops within the delivery budget, well before core's 30 s timeout", async () => {
    const paragraph = "x".repeat(3000);
    const { out, calls, elapsed } = await deliver(
      { content: [paragraph, paragraph, paragraph].join("\n\n") },
      [sent(1), fail(429, "Too Many Requests: retry after 20", 20), sent(2), sent(3)],
    );
    expect(elapsed).toBeLessThanOrEqual(DELIVERY_BUDGET_MS);
    expect(calls).toHaveLength(3);
    expect(out.body).toEqual({
      success: false,
      error: "partial_delivery",
      providerMessageId: "42:2",
    });
  });

  it("reports a partial delivery instead of a retry that would repeat the first part", async () => {
    const paragraph = "x".repeat(3000);
    const { out } = await deliver({ content: `${paragraph}\n\n${paragraph}` }, [
      sent(1),
      fail(429, "Too Many Requests: retry after 60", 60),
    ]);
    expect(out).toMatchObject({
      statusCode: 200,
      body: { success: false, error: "partial_delivery", providerMessageId: "42:1" },
    });
  });

  it("refuses a file-only reply without a retry (text only for now)", async () => {
    const { out, calls } = await deliver(
      { content: "", attachments: [{ name: "a.pdf", type: "application/pdf", url: "https://x" }] },
      [],
    );
    expect(calls).toHaveLength(0);
    expect(out).toMatchObject({
      statusCode: 200,
      body: { success: false, error: "attachment_type_not_supported" },
    });
  });

  it.each([
    ["another channel", "instagram:abc"],
    ["a bare id without the telegram: prefix", "42"],
    ["a group chat id", "telegram:-100123"],
    ["zero", "telegram:0"],
    ["a non-numeric id", "telegram:abc"],
  ])("rejects %s as recipient", async (_label, to) => {
    const { out, calls } = await deliver({ to, content: "hi" }, []);
    expect(out).toMatchObject({ statusCode: 400, body: { error: "invalid_recipient" } });
    expect(calls).toHaveLength(0);
  });

  it("reads the chat id from a telegram: address", () => {
    expect(chatIdFrom("telegram:42")).toBe("42");
  });

  it("answers 503 while the bot token is not configured", async () => {
    const { out } = await deliver({ content: "hi" }, [], { configured: false });
    expect(out.statusCode).toBe(503);
  });
});
