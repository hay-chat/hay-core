import { describe, expect, it } from "vitest";
import { ensureWebhook, webhookSecret, webhookUrl } from "./webhook-setup.js";
import { TelegramApi } from "./telegram-api.js";
import { botApiStub, fail, fakeLogger, ok } from "./test/fakes.js";

const TOKEN = "123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11";
const URL_ =
  "https://api.hay.test/v1/plugins/hay-channel-telegram-bot/webhook?organizationId=org-1";
const logger = fakeLogger();

describe("webhookUrl", () => {
  it("builds core's per-org proxy URL", () => {
    expect(webhookUrl("https://api.hay.test/", "hay-channel-telegram-bot", "org-1")).toBe(URL_);
  });

  it.each([
    ["no public URL", undefined],
    ["plain http", "http://api.hay.test"],
    ["localhost", "https://localhost:3001"],
    ["a port Telegram does not deliver to", "https://api.hay.test:3001"],
    ["garbage", "not a url"],
  ])("is null for %s", (_label, publicUrl) => {
    expect(webhookUrl(publicUrl, "hay-channel-telegram-bot", "org-1")).toBeNull();
  });

  it("accepts Telegram's webhook ports", () => {
    expect(webhookUrl("https://api.hay.test:8443", "p", "o")).toContain(":8443/");
  });
});

describe("webhookSecret", () => {
  it("is stable, per org, and in Telegram's allowed alphabet", () => {
    const secret = webhookSecret(TOKEN, "org-1");
    expect(secret).toBe(webhookSecret(TOKEN, "org-1"));
    expect(secret).not.toBe(webhookSecret(TOKEN, "org-2"));
    expect(secret).not.toBe(webhookSecret("123456:other", "org-1"));
    expect(secret).toMatch(/^[A-Za-z0-9_-]{1,256}$/);
    expect(secret).not.toContain(TOKEN);
  });
});

describe("ensureWebhook", () => {
  it("registers when Telegram has another URL", async () => {
    const { fetchImpl, calls } = botApiStub({
      getWebhookInfo: [ok({ url: "", pending_update_count: 0 })],
      setWebhook: [ok(true)],
    });
    const result = await ensureWebhook({
      api: new TelegramApi(TOKEN, fetchImpl),
      url: URL_,
      secret: "s",
      force: false,
      logger,
    });
    expect(result).toBe("registered");
    expect(calls.map((call) => call.method)).toEqual(["getWebhookInfo", "setWebhook"]);
  });

  it("leaves a matching webhook alone on worker start", async () => {
    const { fetchImpl, calls } = botApiStub({
      getWebhookInfo: [ok({ url: URL_, pending_update_count: 0, allowed_updates: ["message"] })],
    });
    const result = await ensureWebhook({
      api: new TelegramApi(TOKEN, fetchImpl),
      url: URL_,
      secret: "s",
      force: false,
      logger,
    });
    expect(result).toBe("unchanged");
    expect(calls).toHaveLength(1);
  });

  it("always registers when forced (token saved or changed)", async () => {
    const { fetchImpl, calls } = botApiStub({ setWebhook: [ok(true)] });
    await ensureWebhook({
      api: new TelegramApi(TOKEN, fetchImpl),
      url: URL_,
      secret: "s",
      force: true,
      logger,
    });
    expect(calls.map((call) => call.method)).toEqual(["setWebhook"]);
  });

  it("skips without a public URL", async () => {
    const { fetchImpl, calls } = botApiStub({});
    const result = await ensureWebhook({
      api: new TelegramApi(TOKEN, fetchImpl),
      url: null,
      secret: "s",
      force: true,
      logger,
    });
    expect(result).toBe("skipped_no_public_url");
    expect(calls).toHaveLength(0);
  });

  it("surfaces Telegram's refusal", async () => {
    const { fetchImpl } = botApiStub({
      setWebhook: [fail(400, "Bad Request: bad webhook: HTTPS url must be provided for webhook")],
    });
    await expect(
      ensureWebhook({
        api: new TelegramApi(TOKEN, fetchImpl),
        url: URL_,
        secret: "s",
        force: true,
        logger,
      }),
    ).rejects.toThrow(/bad webhook/);
  });
});
