import { describe, expect, it } from "vitest";
import { TelegramApi, TelegramApiError, botIdFromToken, isBotTokenFormat } from "./telegram-api.js";
import { botApiStub, fail, ok } from "./test/fakes.js";

const TOKEN = "123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11";

describe("bot token helpers", () => {
  it("recognises the BotFather token format", () => {
    expect(isBotTokenFormat(TOKEN)).toBe(true);
    expect(isBotTokenFormat("not-a-token")).toBe(false);
    expect(isBotTokenFormat("123456:")).toBe(false);
    expect(isBotTokenFormat("abc:def")).toBe(false);
  });

  it("reads the bot id from the token", () => {
    expect(botIdFromToken(TOKEN)).toBe("123456");
    expect(botIdFromToken("nope")).toBeNull();
  });
});

describe("TelegramApi", () => {
  it("POSTs JSON to api.telegram.org/bot<token>/<method>", async () => {
    const { fetchImpl, calls } = botApiStub({
      sendMessage: [ok({ message_id: 7, chat: { id: 42 } })],
    });
    const sent = await new TelegramApi(TOKEN, fetchImpl).sendMessage("42", "<b>hi</b>", {
      parseMode: "HTML",
    });
    expect(sent).toEqual({ message_id: 7, chat: { id: 42 } });
    expect(calls[0].url).toBe(`https://api.telegram.org/bot${TOKEN}/sendMessage`);
    expect(calls[0].body).toEqual({ chat_id: "42", text: "<b>hi</b>", parse_mode: "HTML" });
  });

  it("registers the webhook for new messages only, with the secret token", async () => {
    const { fetchImpl, calls } = botApiStub({ setWebhook: [ok(true)] });
    await new TelegramApi(TOKEN, fetchImpl).setWebhook("https://api.hay.test/hook", "s3cret");
    expect(calls[0].body).toEqual({
      url: "https://api.hay.test/hook",
      secret_token: "s3cret",
      allowed_updates: ["message"],
    });
  });

  it("maps 401 to an unauthorized error", async () => {
    const { fetchImpl } = botApiStub({ getMe: [fail(401, "Unauthorized")] });
    const error = await new TelegramApi(TOKEN, fetchImpl).getMe().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TelegramApiError);
    expect((error as TelegramApiError).isUnauthorized).toBe(true);
    expect((error as TelegramApiError).message).toBe("Unauthorized");
  });

  it("maps 429 with retry_after", async () => {
    const { fetchImpl } = botApiStub({
      sendMessage: [fail(429, "Too Many Requests: retry after 3", 3)],
    });
    const error = (await new TelegramApi(TOKEN, fetchImpl)
      .sendMessage("1", "x")
      .catch((e: unknown) => e)) as TelegramApiError;
    expect(error.isRateLimited).toBe(true);
    expect(error.retryAfter).toBe(3);
  });

  it("flags entity parse errors", async () => {
    const { fetchImpl } = botApiStub({
      sendMessage: [fail(400, "Bad Request: can't parse entities: unclosed tag")],
    });
    const error = (await new TelegramApi(TOKEN, fetchImpl)
      .sendMessage("1", "x")
      .catch((e: unknown) => e)) as TelegramApiError;
    expect(error.isParseError).toBe(true);
  });

  it("asks Telegram to drop queued updates when re-registering", async () => {
    const { fetchImpl, calls } = botApiStub({ setWebhook: [ok(true)] });
    await new TelegramApi(TOKEN, fetchImpl).setWebhook("https://api.hay.test/hook", "s", {
      dropPendingUpdates: true,
    });
    expect(calls[0].body).toMatchObject({ drop_pending_updates: true });
  });

  it("aborts a call that takes longer than its timeout", async () => {
    const hanging = ((_input: unknown, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      })) as unknown as typeof fetch;
    const error = (await new TelegramApi(TOKEN, hanging, 20)
      .getMe()
      .catch((e: unknown) => e)) as TelegramApiError;
    expect(error).toBeInstanceOf(TelegramApiError);
    expect(error.status).toBe(0);
    expect(error.transport).toBe("timeout");
    expect(error.certainlyNotSent).toBe(false);
  });

  it("knows a refused connection never reached Telegram", async () => {
    const { fetchImpl } = botApiStub({
      getMe: [{ networkError: "fetch failed", code: "ECONNREFUSED" }],
    });
    const error = (await new TelegramApi(TOKEN, fetchImpl)
      .getMe()
      .catch((e: unknown) => e)) as TelegramApiError;
    expect(error.transport).toBe("not_sent");
    expect(error.certainlyNotSent).toBe(true);
  });

  it.each([
    [429, true],
    [400, true],
    [500, false],
    [502, false],
  ])("HTTP %i certainly not sent: %s", async (status, expected) => {
    const { fetchImpl } = botApiStub({ sendMessage: [fail(status, "x")] });
    const error = (await new TelegramApi(TOKEN, fetchImpl)
      .sendMessage("1", "x")
      .catch((e: unknown) => e)) as TelegramApiError;
    expect(error.certainlyNotSent).toBe(expected);
  });

  it("reports a network failure as status 0 without leaking the token", async () => {
    const { fetchImpl } = botApiStub({ getMe: [{ networkError: "socket hang up" }] });
    const error = (await new TelegramApi(TOKEN, fetchImpl)
      .getMe()
      .catch((e: unknown) => e)) as TelegramApiError;
    expect(error.status).toBe(0);
    expect(error.message).not.toContain(TOKEN);
  });
});
