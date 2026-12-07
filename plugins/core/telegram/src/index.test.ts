import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HayAuthValidationContext, HayGlobalContext } from "@hay/plugin-sdk/types";
import plugin from "./index.js";
import { botApiStub, fail, fakeLogger, ok, type BotReply } from "./test/fakes.js";

const TOKEN = "123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11";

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
      getMe: [ok({ id: 123456, is_bot: true, first_name: "Shop", username: "shop_bot" })],
      setWebhook: [ok(true)],
    });
    await expect(definition().onValidateAuth?.(validationCtx(TOKEN))).resolves.toBe(true);
    expect(calls.map((call) => call.method)).toEqual(["getMe", "setWebhook"]);
    expect(calls[1].body).toMatchObject({
      url: "https://api.hay.test/v1/plugins/hay-channel-telegram-bot/webhook?organizationId=org-1",
      secret_token: expect.stringMatching(/^[0-9a-f]{64}$/),
      allowed_updates: ["message"],
    });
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
      setWebhook: [fail(400, "Bad Request: bad webhook: Failed to resolve host")],
    });
    await expect(definition().onValidateAuth?.(validationCtx(TOKEN))).rejects.toThrow(
      /refused the webhook/,
    );
  });
});
