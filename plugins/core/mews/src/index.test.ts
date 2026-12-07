/**
 * onValidateAuth: a real round-trip to configuration/get with both tokens in the body,
 * user-facing errors, and nothing secret in the logs.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import plugin from "./index";

const ACCESS = "access-token-SECRET-654321";
const CLIENT = "client-token-SECRET-123456";

function harness(config: Record<string, string>) {
  const logs: unknown[] = [];
  const logger = {
    info: (...a: unknown[]) => logs.push(a),
    warn: (...a: unknown[]) => logs.push(a),
    error: (...a: unknown[]) => logs.push(a),
    debug: () => {},
  };
  const ctx = { config: { getOptional: (k: string) => config[k] }, logger };
  // The validation hook only reads config and logger.
  const definition = plugin({ logger } as never);
  return { logs, validate: () => definition.onValidateAuth!(ctx as never) };
}

function stubFetch(status: number, body: unknown) {
  const calls: { url: string; init: RequestInit }[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(body), { status });
  });
  return calls;
}

afterEach(() => vi.unstubAllGlobals());

describe("onValidateAuth", () => {
  it("posts both tokens in the body to the chosen environment", async () => {
    const calls = stubFetch(200, { Enterprise: { IsPortfolio: false } });
    const { validate } = harness({ accessToken: ` ${ACCESS} `, clientToken: CLIENT, environment: "demo" });
    await expect(validate()).resolves.toBe(true);
    expect(calls[0].url).toBe("https://api.mews-demo.com/api/connector/v1/configuration/get");
    expect(calls[0].init.method).toBe("POST");
    expect(JSON.parse(String(calls[0].init.body))).toMatchObject({ ClientToken: CLIENT, AccessToken: ACCESS });
  });

  it("defaults to production", async () => {
    const calls = stubFetch(200, { Enterprise: {} });
    await harness({ accessToken: ACCESS, clientToken: CLIENT }).validate();
    expect(calls[0].url).toBe("https://api.mews.com/api/connector/v1/configuration/get");
  });

  it("explains a refused token and logs only the status", async () => {
    stubFetch(401, { Message: `Invalid token ${ACCESS}` });
    const { validate, logs } = harness({ accessToken: ACCESS, clientToken: CLIENT });
    await expect(validate()).rejects.toThrow(/refused the access token/);
    const logged = JSON.stringify(logs);
    expect(logged).toContain("401");
    expect(logged).not.toContain(ACCESS);
    expect(logged).not.toContain(CLIENT);
  });

  it("refuses portfolio tokens", async () => {
    stubFetch(200, { Enterprise: { IsPortfolio: true } });
    await expect(harness({ accessToken: ACCESS, clientToken: CLIENT }).validate()).rejects.toThrow(/portfolio/);
  });

  it("asks for the server's client token when it is missing", async () => {
    stubFetch(200, {});
    await expect(harness({ accessToken: ACCESS }).validate()).rejects.toThrow(/MEWS_CLIENT_TOKEN/);
  });

  it("says when Mews is throttling", async () => {
    stubFetch(429, {});
    await expect(harness({ accessToken: ACCESS, clientToken: CLIENT }).validate()).rejects.toThrow(/limiting/);
  });

  it("does not leak the tokens when the network fails", async () => {
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      throw new Error(`failed sending ${String(init.body)}`);
    });
    const { validate, logs } = harness({ accessToken: ACCESS, clientToken: CLIENT });
    const err = await validate().catch((e: Error) => e);
    expect(String(err)).not.toContain(ACCESS);
    expect(JSON.stringify(logs)).not.toContain(ACCESS);
  });
});
