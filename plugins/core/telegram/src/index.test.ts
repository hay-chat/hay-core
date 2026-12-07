import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  HayAuthValidationContext,
  HayConfigUpdateContext,
  HayGlobalContext,
  HayStartContext,
} from "@hay/plugin-sdk/types";
import plugin from "./index.js";
import { botApiStub, fail, fakeLogger, ok, type BotReply } from "./test/fakes.js";

const TOKEN = "123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11";
const NEW_TOKEN = "654321:XYZ-new-token";
const OUR_URL =
  "https://api.hay.test/v1/plugins/hay-channel-telegram-bot/webhook?organizationId=org-1";
const BOT = ok({ id: 123456, is_bot: true, first_name: "Shop", username: "shop_bot" });

function runtimeCtx(token: string | undefined) {
  return {
    org: { id: "org-1" },
    config: { getOptional: () => token, get: () => token },
    logger: fakeLogger(),
  };
}
const startCtx = (token: string | undefined) => runtimeCtx(token) as unknown as HayStartContext;
const updateCtx = (token: string | undefined) =>
  runtimeCtx(token) as unknown as HayConfigUpdateContext;

function definition() {
  return plugin({ logger: fakeLogger() } as unknown as HayGlobalContext);
}

function validationCtx(token: string | undefined): HayAuthValidationContext {
  return {
    org: { id: "org-1" },
    config: { getOptional: () => token, get: () => token },
    auth: { get: () => null },
    logger: fakeLogger(),
  } as unknown as HayAuthValidationContext;
}

function stubFetch(replies: Record<string, BotReply[]>) {
  const stub = botApiStub(replies);
  vi.stubGlobal("fetch", stub.fetchImpl);
  return stub;
}

beforeEach(() => {
  vi.stubEnv("HAY_PUBLIC_URL", "https://api.hay.test");
  vi.stubEnv("HAY_PLUGIN_ID", "hay-channel-telegram-bot");
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("onValidateAuth", () => {
  it("checks the token with getMe and registers the webhook with its secret", async () => {
    const { calls } = stubFetch({
      getMe: [BOT],
      getWebhookInfo: [ok({ url: "", pending_update_count: 0 })],
      setWebhook: [ok(true)],
    });
    await expect(definition().onValidateAuth?.(validationCtx(TOKEN))).resolves.toBe(true);
    expect(calls.map((call) => call.method)).toEqual(["getMe", "getWebhookInfo", "setWebhook"]);
    expect(calls[2].body).toMatchObject({
      url: OUR_URL,
      secret_token: expect.stringMatching(/^[0-9a-f]{64}$/),
      allowed_updates: ["message"],
      drop_pending_updates: true,
    });
  });

  it("fails when the API URL is not public HTTPS, so Telegram could never deliver", async () => {
    vi.stubEnv("HAY_PUBLIC_URL", "http://localhost:3001");
    vi.stubEnv("NODE_ENV", "production");
    const { calls } = stubFetch({ getMe: [BOT] });
    await expect(definition().onValidateAuth?.(validationCtx(TOKEN))).rejects.toThrow(
      /cannot reach this Hay.chat server/,
    );
    expect(calls.map((call) => call.method)).toEqual(["getMe"]);
  });

  it("accepts a local API URL in development (webhook skipped)", async () => {
    vi.stubEnv("HAY_PUBLIC_URL", "http://localhost:3001");
    vi.stubEnv("NODE_ENV", "development");
    const { calls } = stubFetch({ getMe: [BOT] });
    await expect(definition().onValidateAuth?.(validationCtx(TOKEN))).resolves.toBe(true);
    expect(calls.map((call) => call.method)).toEqual(["getMe"]);
  });

  it("refuses a bot already connected to another workspace, without touching its webhook", async () => {
    const { calls } = stubFetch({
      getMe: [BOT],
      getWebhookInfo: [ok({ url: OUR_URL.replace("org-1", "org-2"), pending_update_count: 0 })],
    });
    await expect(definition().onValidateAuth?.(validationCtx(TOKEN))).rejects.toThrow(
      /already connected to another Hay.chat workspace/,
    );
    expect(calls.map((call) => call.method)).not.toContain("setWebhook");
  });

  it("asks for the token when it is empty", async () => {
    await expect(definition().onValidateAuth?.(validationCtx(""))).rejects.toThrow(/BotFather/);
  });

  it("refuses a value that is not a bot token without calling Telegram", async () => {
    const { calls } = stubFetch({});
    await expect(definition().onValidateAuth?.(validationCtx("hello"))).rejects.toThrow(
      /does not look like a bot token/,
    );
    expect(calls).toHaveLength(0);
  });

  it("explains a token Telegram rejects", async () => {
    stubFetch({ getMe: [fail(401, "Unauthorized")] });
    await expect(definition().onValidateAuth?.(validationCtx(TOKEN))).rejects.toThrow(
      /did not accept this bot token/,
    );
  });

  it("explains a webhook Telegram refuses", async () => {
    stubFetch({
      getMe: [ok({ id: 123456, is_bot: true, first_name: "Shop" })],
      getWebhookInfo: [ok({ url: "", pending_update_count: 0 })],
      setWebhook: [fail(400, "Bad Request: bad webhook: Failed to resolve host")],
    });
    await expect(definition().onValidateAuth?.(validationCtx(TOKEN))).rejects.toThrow(
      /refused the webhook/,
    );
  });
});

describe("onStart", () => {
  it("leaves a correct webhook alone", async () => {
    const { calls } = stubFetch({
      getWebhookInfo: [ok({ url: OUR_URL, pending_update_count: 0, allowed_updates: ["message"] })],
    });
    await definition().onStart?.(startCtx(TOKEN));
    expect(calls.map((call) => call.method)).toEqual(["getWebhookInfo"]);
  });

  it("repairs a missing webhook without dropping queued messages", async () => {
    const { calls } = stubFetch({
      getWebhookInfo: [ok({ url: "", pending_update_count: 3 })],
      setWebhook: [ok(true)],
    });
    await definition().onStart?.(startCtx(TOKEN));
    expect(calls.map((call) => call.method)).toEqual(["getWebhookInfo", "setWebhook"]);
    expect(calls[1].body).not.toHaveProperty("drop_pending_updates");
  });

  it("does not take over a bot another workspace connected, and does not throw", async () => {
    const { calls } = stubFetch({
      getWebhookInfo: [ok({ url: OUR_URL.replace("org-1", "org-2"), pending_update_count: 0 })],
    });
    await expect(definition().onStart?.(startCtx(TOKEN))).resolves.toBeUndefined();
    expect(calls.map((call) => call.method)).toEqual(["getWebhookInfo"]);
  });

  it("never throws when Telegram is down", async () => {
    stubFetch({ getWebhookInfo: [{ networkError: "socket hang up" }] });
    await expect(definition().onStart?.(startCtx(TOKEN))).resolves.toBeUndefined();
  });

  it("stays inactive without a token", async () => {
    const { calls } = stubFetch({});
    await definition().onStart?.(startCtx(undefined));
    expect(calls).toHaveLength(0);
  });
});

describe("onConfigUpdate", () => {
  it("re-registers with the same token, dropping queued updates", async () => {
    const plugin = definition();
    const { calls } = stubFetch({
      getWebhookInfo: [
        ok({ url: OUR_URL, pending_update_count: 0, allowed_updates: ["message"] }),
        ok({ url: OUR_URL, pending_update_count: 0, allowed_updates: ["message"] }),
      ],
      setWebhook: [ok(true)],
    });
    await plugin.onStart?.(startCtx(TOKEN));
    await plugin.onConfigUpdate?.(updateCtx(TOKEN));
    expect(calls.map((call) => call.method)).toEqual([
      "getWebhookInfo",
      "getWebhookInfo",
      "setWebhook",
    ]);
    expect(calls[2].body).toMatchObject({ drop_pending_updates: true });
  });

  it("removes the old bot's webhook when the token is replaced", async () => {
    const plugin = definition();
    const { calls } = stubFetch({
      getWebhookInfo: [
        ok({ url: OUR_URL, pending_update_count: 0, allowed_updates: ["message"] }), // start, old bot
        ok({ url: OUR_URL, pending_update_count: 0 }), // release, old bot
        ok({ url: "", pending_update_count: 0 }), // ensure, new bot
      ],
      deleteWebhook: [ok(true)],
      setWebhook: [ok(true)],
    });
    await plugin.onStart?.(startCtx(TOKEN));
    await plugin.onConfigUpdate?.(updateCtx(NEW_TOKEN));

    const tokenOf = (url: string) => url.slice(url.indexOf("/bot") + 4, url.lastIndexOf("/"));
    expect(calls.map((call) => [call.method, tokenOf(call.url)])).toEqual([
      ["getWebhookInfo", TOKEN],
      ["getWebhookInfo", TOKEN],
      ["deleteWebhook", TOKEN],
      ["getWebhookInfo", NEW_TOKEN],
      ["setWebhook", NEW_TOKEN],
    ]);
  });

  it("removes the webhook when the token is cleared", async () => {
    const plugin = definition();
    const { calls } = stubFetch({
      getWebhookInfo: [
        ok({ url: OUR_URL, pending_update_count: 0, allowed_updates: ["message"] }),
        ok({ url: OUR_URL, pending_update_count: 0 }),
      ],
      deleteWebhook: [ok(true)],
    });
    await plugin.onStart?.(startCtx(TOKEN));
    await plugin.onConfigUpdate?.(updateCtx(""));
    expect(calls.map((call) => call.method)).toEqual([
      "getWebhookInfo",
      "getWebhookInfo",
      "deleteWebhook",
    ]);
  });
});
