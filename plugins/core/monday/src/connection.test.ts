import { describe, it, expect } from "vitest";
import { authorizationHeader, defaultAuthMode, getAuthMode, parseBoardRefs, readConnection } from "./connection.js";

const config = (values: Record<string, unknown>) => ({
  getOptional: <T>(key: string) => values[key] as T | undefined,
});
const auth = (credentials: Record<string, unknown> | null) => ({
  get: () => (credentials ? { methodId: "hay-plugin-monday-oauth", credentials } : null),
});

describe("auth mode", () => {
  it("defaults to OAuth only when the server has the monday.com app", () => {
    expect(defaultAuthMode({ MONDAY_CLIENT_ID: "abc" })).toBe("oauth");
    expect(defaultAuthMode({ MONDAY_CLIENT_ID: " " })).toBe("token");
    expect(defaultAuthMode({})).toBe("token");
  });

  it("keeps the merchant's choice and ignores unknown values", () => {
    expect(getAuthMode(config({ authMode: "token" }), { MONDAY_CLIENT_ID: "abc" })).toBe("token");
    expect(getAuthMode(config({ authMode: "other" }), { MONDAY_CLIENT_ID: "abc" })).toBe("oauth");
  });
});

describe("readConnection", () => {
  it("uses the OAuth access token as a Bearer token", () => {
    const connection = readConnection(config({ authMode: "oauth" }), auth({ accessToken: "tok" }));
    expect(connection).toEqual({ mode: "oauth", accessToken: "tok" });
    if ("missing" in connection) throw new Error("expected a connection");
    expect(authorizationHeader(connection)).toBe("Bearer tok");
  });

  it("sends a personal token as is, without a pasted Bearer prefix", () => {
    const connection = readConnection(config({ authMode: "token", apiToken: " Bearer abc " }), auth(null));
    expect(connection).toEqual({ mode: "token", apiToken: "abc" });
    if ("missing" in connection) throw new Error("expected a connection");
    expect(authorizationHeader(connection)).toBe("abc");
  });

  it("says what is missing", () => {
    expect(readConnection(config({ authMode: "oauth" }), auth(null))).toEqual({ missing: expect.stringMatching(/not connected/) });
    expect(readConnection(config({ authMode: "token" }), auth(null))).toEqual({ missing: expect.stringMatching(/API token/) });
  });
});

describe("parseBoardRefs", () => {
  it("splits lines and reads links, ids and names", () => {
    expect(parseBoardRefs("https://acme.monday.com/boards/12/views/3\n34; Support")).toEqual([
      { id: "12", raw: "https://acme.monday.com/boards/12/views/3" },
      { id: "34", raw: "34" },
      { name: "Support", raw: "Support" },
    ]);
  });
});
