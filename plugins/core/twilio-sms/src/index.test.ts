import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  HayAuthValidationContext,
  HayGlobalContext,
  HaySetupStatusContext,
} from "@hay/plugin-sdk/types";
import plugin from "./index.js";
import { setupStatus } from "./setup.js";
import { parseSender, normalizeE164, readSettings, webhookUrl } from "./settings.js";
import {
  ACCOUNT_SID,
  API_KEY_SID,
  AUTH_TOKEN,
  OUR_NUMBER,
  SERVICE_SID,
  basicAuth,
  fail,
  fakeLogger,
  ok,
  twilioStub,
  type TwilioReply,
} from "./test/fakes.js";

const OUR_URL = "https://api.hay.test/v1/plugins/hay-channel-sms-twilio/webhook?organizationId=org-1";

type Config = Record<string, string | undefined>;
const BASE: Config = { accountSid: ACCOUNT_SID, authToken: AUTH_TOKEN, sender: OUR_NUMBER };

function configApi(config: Config) {
  return { getOptional: (key: string) => config[key], get: (key: string) => config[key] };
}

function validationCtx(config: Config): HayAuthValidationContext {
  return {
    org: { id: "org-1" },
    config: configApi(config),
    auth: { get: () => null },
    logger: fakeLogger(),
  } as unknown as HayAuthValidationContext;
}

function statusCtx(config: Config): HaySetupStatusContext {
  return {
    org: { id: "org-1" },
    config: configApi(config),
    auth: { get: () => null },
    logger: fakeLogger(),
  } as unknown as HaySetupStatusContext;
}

const definition = () => plugin({ logger: fakeLogger() } as unknown as HayGlobalContext);

function stubFetch(replies: Record<string, TwilioReply[]>) {
  const stub = twilioStub(replies);
  vi.stubGlobal("fetch", stub.fetchImpl);
  return stub;
}

const ACCOUNT = ok({ sid: ACCOUNT_SID, status: "active" });
const NUMBER = (extra: Record<string, unknown> = {}) =>
  ok({
    incoming_phone_numbers: [
      { sid: "PN1", phone_number: OUR_NUMBER, capabilities: { sms: true }, sms_url: "", sms_method: "POST", ...extra },
    ],
  });

beforeEach(() => {
  vi.stubEnv("HAY_PUBLIC_URL", "https://api.hay.test");
  vi.stubEnv("HAY_PLUGIN_ID", "hay-channel-sms-twilio");
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("settings", () => {
  it("normalises typed phone numbers to E.164 and refuses numbers without a country code", () => {
    expect(normalizeE164("+55 (11) 91234-5678")).toBe("+5511912345678");
    expect(normalizeE164("0055 11 912345678")).toBe("+5511912345678");
    expect(normalizeE164("11 91234-5678")).toBeNull();
    expect(normalizeE164("+0 123")).toBeNull();
  });

  it("reads a number or a Messaging Service as the sender", () => {
    expect(parseSender(" +1 500 555 0006 ")).toEqual({ kind: "number", phoneNumber: OUR_NUMBER });
    expect(parseSender(SERVICE_SID)).toEqual({ kind: "service", serviceSid: SERVICE_SID });
    expect(parseSender("MG123")).toBeNull();
  });

  it("sends with the API key when one is set, otherwise with the auth token", () => {
    const withKey = readSettings(configApi({ ...BASE, apiKeySid: API_KEY_SID, apiKeySecret: "s" }) as never);
    expect("settings" in withKey && withKey.settings.rest).toEqual({
      accountSid: ACCOUNT_SID,
      username: API_KEY_SID,
      password: "s",
    });
    const withToken = readSettings(configApi(BASE) as never);
    expect("settings" in withToken && withToken.settings.rest.username).toBe(ACCOUNT_SID);
  });

  it("builds the webhook URL from the public API URL", () => {
    expect(webhookUrl("https://api.hay.test/", "hay-channel-sms-twilio", "org-1")).toBe(OUR_URL);
    expect(webhookUrl(undefined, "p", "org-1")).toBeNull();
    expect(webhookUrl("not a url", "p", "org-1")).toBeNull();
  });
});

describe("onValidateAuth", () => {
  it("checks the token on the account and that the number belongs to it", async () => {
    const { calls } = stubFetch({ "IncomingPhoneNumbers.json": [NUMBER()], [`${ACCOUNT_SID}.json`]: [ACCOUNT] });
    await expect(definition().onValidateAuth?.(validationCtx(BASE))).resolves.toBe(true);
    expect(calls.map((c) => c.path)).toEqual([
      `/2010-04-01/Accounts/${ACCOUNT_SID}.json`,
      `/2010-04-01/Accounts/${ACCOUNT_SID}/IncomingPhoneNumbers.json`,
    ]);
    expect(calls[0].authorization).toBe(basicAuth(ACCOUNT_SID, AUTH_TOKEN));
    expect(new URL(calls[1].url).searchParams.get("PhoneNumber")).toBe(OUR_NUMBER);
  });

  it("checks the sender with the API key when one is set", async () => {
    const { calls } = stubFetch({ "IncomingPhoneNumbers.json": [NUMBER()], [`${ACCOUNT_SID}.json`]: [ACCOUNT] });
    await definition().onValidateAuth?.(
      validationCtx({ ...BASE, apiKeySid: API_KEY_SID, apiKeySecret: "secret" }),
    );
    expect(calls[0].authorization).toBe(basicAuth(ACCOUNT_SID, AUTH_TOKEN));
    expect(calls[1].authorization).toBe(basicAuth(API_KEY_SID, "secret"));
  });

  it("checks a Messaging Service on the Messaging API", async () => {
    const { calls } = stubFetch({
      [`${ACCOUNT_SID}.json`]: [ACCOUNT],
      [`Services/${SERVICE_SID}`]: [ok({ sid: SERVICE_SID })],
    });
    await expect(
      definition().onValidateAuth?.(validationCtx({ ...BASE, sender: SERVICE_SID })),
    ).resolves.toBe(true);
    expect(calls[1].url).toBe(`https://messaging.twilio.com/v1/Services/${SERVICE_SID}`);
  });

  it("explains credentials Twilio rejects", async () => {
    stubFetch({ [`${ACCOUNT_SID}.json`]: [fail(401, 20003, "Authenticate")] });
    await expect(definition().onValidateAuth?.(validationCtx(BASE))).rejects.toThrow(
      /did not accept this Account SID and Auth Token/,
    );
  });

  it("refuses a suspended account", async () => {
    stubFetch({ [`${ACCOUNT_SID}.json`]: [ok({ sid: ACCOUNT_SID, status: "suspended" })] });
    await expect(definition().onValidateAuth?.(validationCtx(BASE))).rejects.toThrow(/suspended/);
  });

  it("refuses a number that is not in the account", async () => {
    stubFetch({
      [`${ACCOUNT_SID}.json`]: [ACCOUNT],
      "IncomingPhoneNumbers.json": [ok({ incoming_phone_numbers: [] })],
    });
    await expect(definition().onValidateAuth?.(validationCtx(BASE))).rejects.toThrow(
      /is not a number in this Twilio account/,
    );
  });

  it("refuses a number that cannot do SMS", async () => {
    stubFetch({
      [`${ACCOUNT_SID}.json`]: [ACCOUNT],
      "IncomingPhoneNumbers.json": [NUMBER({ capabilities: { sms: false } })],
    });
    await expect(definition().onValidateAuth?.(validationCtx(BASE))).rejects.toThrow(/cannot send or receive SMS/);
  });

  it("refuses an unknown Messaging Service", async () => {
    stubFetch({
      [`${ACCOUNT_SID}.json`]: [ACCOUNT],
      [`Services/${SERVICE_SID}`]: [fail(404, 20404, "not found")],
    });
    await expect(
      definition().onValidateAuth?.(validationCtx({ ...BASE, sender: SERVICE_SID })),
    ).rejects.toThrow(/was not found in this Twilio account/);
  });

  it("explains an API key Twilio rejects", async () => {
    stubFetch({
      [`${ACCOUNT_SID}.json`]: [ACCOUNT],
      "IncomingPhoneNumbers.json": [fail(401, 20003, "Authenticate")],
    });
    await expect(
      definition().onValidateAuth?.(validationCtx({ ...BASE, apiKeySid: API_KEY_SID, apiKeySecret: "x" })),
    ).rejects.toThrow(/did not accept the API key/);
  });

  it("reports a rate limit or outage as such, not as bad credentials", async () => {
    stubFetch({ [`${ACCOUNT_SID}.json`]: [fail(429, 20429, "Too Many Requests")] });
    await expect(definition().onValidateAuth?.(validationCtx(BASE))).rejects.toThrow(/Could not reach Twilio/);
  });

  it.each([
    [{ ...BASE, accountSid: "" }, /Paste your Twilio Account SID/],
    [{ ...BASE, accountSid: "AC123" }, /does not look like an Account SID/],
    [{ ...BASE, authToken: " " }, /Auth Token/],
    [{ ...BASE, sender: "" }, /Enter the Twilio number/],
    [{ ...BASE, sender: "11 91234-5678" }, /international format/],
    [{ ...BASE, apiKeySid: API_KEY_SID }, /both the API key SID and the API key secret/],
    [{ ...BASE, apiKeySid: "SK1", apiKeySecret: "x" }, /does not look like an API key SID/],
  ])("refuses incomplete or malformed settings without calling Twilio (%#)", async (config, message) => {
    const { calls } = stubFetch({});
    await expect(definition().onValidateAuth?.(validationCtx(config))).rejects.toThrow(message);
    expect(calls).toHaveLength(0);
  });

  it("fails when this server has no public URL Twilio could call", async () => {
    vi.stubEnv("HAY_PUBLIC_URL", "");
    vi.stubEnv("NODE_ENV", "production");
    stubFetch({ "IncomingPhoneNumbers.json": [NUMBER()], [`${ACCOUNT_SID}.json`]: [ACCOUNT] });
    await expect(definition().onValidateAuth?.(validationCtx(BASE))).rejects.toThrow(/HAY_PUBLIC_URL/);
  });
});

describe("setup status", () => {
  it("is done when the number's incoming webhook is our URL, and shows the URL", async () => {
    stubFetch({ "IncomingPhoneNumbers.json": [NUMBER({ sms_url: OUR_URL })] });
    await expect(setupStatus(statusCtx(BASE), OUR_URL)).resolves.toEqual({
      state: "connected",
      account: OUR_NUMBER,
      steps: { webhook: { done: true, message: OUR_URL } },
    });
  });

  it("asks for the webhook while the number points elsewhere", async () => {
    stubFetch({ "IncomingPhoneNumbers.json": [NUMBER({ sms_url: "https://demo.twilio.com/welcome/sms/reply" })] });
    const status = await setupStatus(statusCtx(BASE), OUR_URL);
    expect(status.state).toBe("needs_action");
    expect(status.steps?.webhook).toEqual({ done: false, message: OUR_URL });
  });

  it("checks a Messaging Service's inbound URL", async () => {
    stubFetch({
      [`Services/${SERVICE_SID}`]: [
        ok({ sid: SERVICE_SID, inbound_request_url: OUR_URL, inbound_method: "POST", use_inbound_webhook_on_number: false }),
      ],
    });
    const status = await setupStatus(statusCtx({ ...BASE, sender: SERVICE_SID }), OUR_URL);
    expect(status.steps?.webhook.done).toBe(true);
  });

  it("is not set up without credentials, and still shows the URL", async () => {
    const status = await setupStatus(statusCtx({}), OUR_URL);
    expect(status).toEqual({ state: "not_set_up", steps: { webhook: { done: false, message: OUR_URL } } });
  });

  it("reports an error when Twilio cannot be read", async () => {
    stubFetch({ "IncomingPhoneNumbers.json": [fail(401, 20003, "Authenticate")] });
    const status = await setupStatus(statusCtx(BASE), OUR_URL);
    expect(status.state).toBe("error");
  });
});

describe("lifecycle", () => {
  it("starts inactive without credentials and never throws", async () => {
    const ctx = { org: { id: "org-1" }, config: configApi({}), logger: fakeLogger() };
    await expect(definition().onStart?.(ctx as never)).resolves.toBeUndefined();
  });
});
