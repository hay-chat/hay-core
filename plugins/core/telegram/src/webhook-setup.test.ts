import { describe, expect, it } from "vitest";
import {
  WebhookOwnedByOtherOrgError,
  ensureWebhook,
  releaseWebhook,
  webhookSecret,
  webhookUrl,
} from "./webhook-setup.js";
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

  it("always registers when forced (token saved or changed), dropping queued updates", async () => {
    const { fetchImpl, calls } = botApiStub({
      getWebhookInfo: [ok({ url: URL_, pending_update_count: 12, allowed_updates: ["message"] })],
      setWebhook: [ok(true)],
    });
    await ensureWebhook({
      api: new TelegramApi(TOKEN, fetchImpl),
      url: URL_,
      secret: "s",
      force: true,
      logger,
    });
    expect(calls.map((call) => call.method)).toEqual(["getWebhookInfo", "setWebhook"]);
    expect(calls[1].body).toMatchObject({ drop_pending_updates: true });
  });

  it("keeps queued updates on a worker start that only repairs the registration", async () => {
    const { fetchImpl, calls } = botApiStub({
      getWebhookInfo: [ok({ url: "", pending_update_count: 0 })],
      setWebhook: [ok(true)],
    });
    await ensureWebhook({
      api: new TelegramApi(TOKEN, fetchImpl),
      url: URL_,
      secret: "s",
      force: false,
      logger,
    });
    expect(calls[1].body).not.toHaveProperty("drop_pending_updates");
  });

  it.each([true, false])(
    "never takes over a bot connected to another organization (force: %s)",
    async (force) => {
      const { fetchImpl, calls } = botApiStub({
        getWebhookInfo: [
          ok({ url: URL_.replace("org-1", "org-2"), pending_update_count: 0 }),
        ],
      });
      await expect(
        ensureWebhook({ api: new TelegramApi(TOKEN, fetchImpl), url: URL_, secret: "s", force, logger }),
      ).rejects.toBeInstanceOf(WebhookOwnedByOtherOrgError);
      expect(calls.map((call) => call.method)).toEqual(["getWebhookInfo"]);
    },
  );

  it("replaces a webhook that belongs to another service", async () => {
    const { fetchImpl, calls } = botApiStub({
      getWebhookInfo: [ok({ url: "https://other.example/hook", pending_update_count: 0 })],
      setWebhook: [ok(true)],
    });
    await expect(
      ensureWebhook({ api: new TelegramApi(TOKEN, fetchImpl), url: URL_, secret: "s", force: true, logger }),
    ).resolves.toBe("registered");
    expect(calls.map((call) => call.method)).toEqual(["getWebhookInfo", "setWebhook"]);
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
      getWebhookInfo: [ok({ url: "", pending_update_count: 0 })],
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

describe("releaseWebhook", () => {
  it("deletes the old bot's webhook when it still points at this org", async () => {
    const { fetchImpl, calls } = botApiStub({
      getWebhookInfo: [ok({ url: URL_, pending_update_count: 0 })],
      deleteWebhook: [ok(true)],
    });
    await releaseWebhook({ api: new TelegramApi(TOKEN, fetchImpl), url: URL_, logger });
    expect(calls.map((call) => call.method)).toEqual(["getWebhookInfo", "deleteWebhook"]);
  });

  it("leaves a webhook that now points elsewhere alone", async () => {
    const { fetchImpl, calls } = botApiStub({
      getWebhookInfo: [ok({ url: "https://other.example/hook", pending_update_count: 0 })],
    });
    await releaseWebhook({ api: new TelegramApi(TOKEN, fetchImpl), url: URL_, logger });
    expect(calls.map((call) => call.method)).toEqual(["getWebhookInfo"]);
  });

  it("never throws when the old token was revoked", async () => {
    const { fetchImpl } = botApiStub({ getWebhookInfo: [fail(401, "Unauthorized")] });
    await expect(
      releaseWebhook({ api: new TelegramApi(TOKEN, fetchImpl), url: URL_, logger }),
    ).resolves.toBeUndefined();
  });
});
