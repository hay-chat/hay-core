import { describe, it, expect } from "vitest";
import {
  OAUTH_SCOPES,
  defaultAuthMode,
  getAuthMode,
  readAccessToken,
  validationError,
} from "./connection.js";

const config = (values: Record<string, unknown>) => ({
  getOptional: <T>(key: string) => values[key] as T | undefined,
});
const auth = (credentials: Record<string, unknown> | null) => ({
  get: () => (credentials ? { methodId: "calendly-oauth", credentials } : null),
});

describe("auth mode", () => {
  it("defaults to OAuth only when the server has the Calendly app", () => {
    expect(defaultAuthMode({ CALENDLY_CLIENT_ID: "abc" })).toBe("oauth");
    expect(defaultAuthMode({ CALENDLY_CLIENT_ID: " " })).toBe("token");
    expect(defaultAuthMode({})).toBe("token");
  });

  it("keeps the merchant's choice and ignores unknown values", () => {
    const env = { CALENDLY_CLIENT_ID: "abc" };
    expect(getAuthMode(config({ authMode: "token" }), env)).toBe("token");
    expect(getAuthMode(config({ authMode: "oauth" }), {})).toBe("oauth");
    expect(getAuthMode(config({ authMode: "other" }), env)).toBe("oauth");
  });
});

describe("readAccessToken", () => {
  it("prefers the connected account's OAuth token", () => {
    expect(readAccessToken(config({ accessToken: "pat" }), auth({ accessToken: " oauth " }))).toBe(
      "oauth",
    );
  });

  it("falls back to the token method's value, then the pasted token without a Bearer prefix", () => {
    expect(readAccessToken(config({}), auth({ apiKey: "key" }))).toBe("key");
    expect(readAccessToken(config({ accessToken: "  Bearer abc.def " }), auth(null))).toBe(
      "abc.def",
    );
    expect(readAccessToken(config({}))).toBe("");
  });
});

describe("validationError", () => {
  it("tells OAuth users to reconnect and token users to check the token", () => {
    expect(validationError(401, "oauth")).toContain("Connect again");
    expect(validationError(401, "token")).toContain("personal access token");
  });

  it("names the scopes a token is missing", () => {
    expect(validationError(403, "token")).toContain(OAUTH_SCOPES.join(", "));
  });

  it("maps rate limits and other statuses", () => {
    expect(validationError(429, "token")).toContain("rate limiting");
    expect(validationError(500, "oauth")).toContain("status 500");
  });
});
