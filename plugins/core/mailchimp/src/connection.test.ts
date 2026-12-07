import { afterEach, describe, it, expect, vi } from "vitest";
import {
  OAUTH_METADATA_URL,
  apiBaseUrl,
  cleanDc,
  dcFromApiKey,
  defaultAuthMode,
  fetchMetadata,
  getAuthMode,
  readConnection,
  resolveDc,
  validationError,
} from "./connection.js";

const config = (values: Record<string, unknown>) => ({
  getOptional: <T>(key: string) => values[key] as T | undefined,
});
const auth = (credentials: Record<string, unknown> | null) => ({
  get: () => (credentials ? { methodId: "mailchimp-oauth", credentials } : null),
});

function stubFetch(status: number, body: unknown) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), init });
    return new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  });
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("auth mode", () => {
  it("defaults to OAuth only when the server has the Mailchimp app", () => {
    expect(defaultAuthMode({ MAILCHIMP_CLIENT_ID: "abc" })).toBe("oauth");
    expect(defaultAuthMode({ MAILCHIMP_CLIENT_ID: " " })).toBe("apiKey");
    expect(defaultAuthMode({})).toBe("apiKey");
  });

  it("keeps the merchant's choice and ignores unknown values", () => {
    const env = { MAILCHIMP_CLIENT_ID: "abc" };
    expect(getAuthMode(config({ authMode: "apiKey" }), env)).toBe("apiKey");
    expect(getAuthMode(config({ authMode: "oauth" }), {})).toBe("oauth");
    expect(getAuthMode(config({ authMode: "token" }), env)).toBe("oauth");
  });
});

describe("data center", () => {
  it("reads it from the API key's suffix", () => {
    expect(dcFromApiKey("0123456789abcdef-us6")).toBe("us6");
    expect(dcFromApiKey("0123456789abcdef-US21")).toBe("us21");
    expect(dcFromApiKey("0123456789abcdef")).toBe("");
    expect(dcFromApiKey("abc-evil.com")).toBe("");
  });

  it("accepts only data-center names", () => {
    expect(cleanDc("us6")).toBe("us6");
    expect(cleanDc("us6.example.com")).toBe("");
    expect(cleanDc(undefined)).toBe("");
    expect(apiBaseUrl("us6")).toBe("https://us6.api.mailchimp.com/3.0");
  });
});

describe("readConnection", () => {
  it("prefers the connected account's OAuth token and its stored data center", () => {
    expect(
      readConnection(config({ apiKey: "k-us1" }), auth({ accessToken: " tok ", dc: "us19" })),
    ).toEqual({
      mode: "oauth",
      token: "tok",
      dc: "us19",
    });
  });

  it("falls back to an API key, from the auth state or the config field", () => {
    expect(readConnection(config({}), auth({ apiKey: "key-us2" }))).toEqual({
      mode: "apiKey",
      token: "key-us2",
      dc: "us2",
    });
    expect(readConnection(config({ apiKey: " Bearer key-us3 " }), auth(null))).toEqual({
      mode: "apiKey",
      token: "key-us3",
      dc: "us3",
    });
    expect(readConnection(config({}))).toBeNull();
  });
});

describe("fetchMetadata / resolveDc", () => {
  it("reads the data center and account name with the OAuth header", async () => {
    const calls = stubFetch(200, {
      dc: "us19",
      accountname: "Ana's Shop",
      api_endpoint: "https://us19.api.mailchimp.com",
    });
    await expect(fetchMetadata("tok")).resolves.toEqual({ dc: "us19", accountName: "Ana's Shop" });
    expect(calls[0].url).toBe(OAUTH_METADATA_URL);
    expect((calls[0].init.headers as Record<string, string>).Authorization).toBe("OAuth tok");
  });

  it("falls back to the api_endpoint host", async () => {
    stubFetch(200, { api_endpoint: "https://us7.api.mailchimp.com" });
    await expect(fetchMetadata("tok")).resolves.toEqual({ dc: "us7" });
  });

  it("treats Mailchimp's 200 invalid_token answer as a revoked connection", async () => {
    stubFetch(200, { error: "invalid_token", error_description: "Unable to load login and user" });
    await expect(fetchMetadata("tok")).rejects.toThrow("Connect again");
  });

  it("uses a known data center without a request, and reads OAuth's from the metadata", async () => {
    const calls = stubFetch(200, { dc: "us5" });
    await expect(resolveDc({ mode: "apiKey", token: "k-us1", dc: "us1" })).resolves.toBe("us1");
    expect(calls).toHaveLength(0);
    await expect(resolveDc({ mode: "oauth", token: "tok", dc: "" })).resolves.toBe("us5");
    expect(calls).toHaveLength(1);
  });

  it("explains an API key without a data center", async () => {
    await expect(resolveDc({ mode: "apiKey", token: "nodash", dc: "" })).rejects.toThrow("-us6");
  });
});

describe("validationError", () => {
  it("tells OAuth users to reconnect and API key users to check the key", () => {
    expect(validationError(401, "oauth")).toContain("Connect again");
    expect(validationError(401, "apiKey")).toContain("API key");
  });

  it("maps roles, rate limits and other statuses", () => {
    expect(validationError(403, "oauth")).toContain("Manager or Admin");
    expect(validationError(429, "apiKey")).toContain("rate limiting");
    expect(validationError(500, "oauth")).toContain("status 500");
  });
});
