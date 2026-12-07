import { describe, expect, it } from "vitest";
import { apiBaseUrl, getAuthMode, getRegion, readAccessToken } from "./connection";

function config(values: Record<string, unknown>) {
  return { getOptional: <T>(key: string) => values[key] as T | undefined };
}

function auth(credentials: Record<string, unknown> | null) {
  return { get: () => (credentials ? { methodId: "m", credentials } : null) };
}

describe("connection", () => {
  it("defaults to OAuth and the US region", () => {
    expect(getAuthMode(config({}))).toBe("oauth");
    expect(getAuthMode(config({ authMode: "token" }))).toBe("token");
    expect(getRegion(config({}))).toBe("us");
    expect(getRegion(config({ region: " EU " }))).toBe("eu");
    expect(getRegion(config({ region: "mars" }))).toBe("us");
    expect(apiBaseUrl("au")).toBe("https://api.au.intercom.io");
  });

  it("prefers the connected account's token, then the pasted one, without a Bearer prefix", () => {
    expect(readAccessToken(config({ accessToken: "pasted" }), auth({ accessToken: "oauth" }))).toBe(
      "oauth",
    );
    expect(readAccessToken(config({}), auth({ apiKey: "key" }))).toBe("key");
    expect(readAccessToken(config({ accessToken: " Bearer pasted " }), auth(null))).toBe("pasted");
    expect(readAccessToken(config({}))).toBe("");
  });
});
