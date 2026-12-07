import { describe, it, expect } from "vitest";
import { defaultAuthMode, getAuthMode, mcpEnv, readConnection } from "./connection.js";

const config = (values: Record<string, unknown>) => ({
  getOptional: <T>(key: string) => values[key] as T | undefined,
});
const auth = (credentials: Record<string, unknown> | null) => ({
  get: () => (credentials ? { methodId: "hay-plugin-attio-oauth", credentials } : null),
});

describe("auth mode", () => {
  it("defaults to OAuth only when the server has the Attio app", () => {
    expect(defaultAuthMode({ ATTIO_CLIENT_ID: "abc" })).toBe("oauth");
    expect(defaultAuthMode({ ATTIO_CLIENT_ID: " " })).toBe("token");
    expect(defaultAuthMode({})).toBe("token");
  });

  it("keeps the merchant's choice and ignores unknown values", () => {
    const env = { ATTIO_CLIENT_ID: "abc" };
    expect(getAuthMode(config({ authMode: "token" }), env)).toBe("token");
    expect(getAuthMode(config({ authMode: "oauth" }), {})).toBe("oauth");
    expect(getAuthMode(config({ authMode: "other" }), env)).toBe("oauth");
  });
});

describe("readConnection", () => {
  it("uses the OAuth access token, or the one core merged into the config", () => {
    expect(readConnection(config({ authMode: "oauth" }), auth({ accessToken: "tok" }))).toEqual({
      mode: "oauth",
      accessToken: "tok",
    });
    expect(readConnection(config({ authMode: "oauth", accessToken: "tok2" }), auth(null))).toEqual({
      mode: "oauth",
      accessToken: "tok2",
    });
  });

  it("uses the pasted access token in token mode, without a copied Bearer prefix", () => {
    expect(
      readConnection(config({ authMode: "token", apiKey: " Bearer abc123 " }), auth(null)),
    ).toEqual({
      mode: "token",
      accessToken: "abc123",
    });
  });

  it("says what is missing", () => {
    expect(readConnection(config({ authMode: "oauth" }), auth(null))).toEqual({
      missing: expect.stringMatching(/not connected/),
    });
    expect(readConnection(config({ authMode: "token" }), auth(null))).toEqual({
      missing: expect.stringMatching(/access token/),
    });
  });
});

describe("mcpEnv", () => {
  it("passes the token and the optional defaults to the MCP server", () => {
    const connection = { mode: "token" as const, accessToken: "abc" };
    expect(mcpEnv(connection, config({}))).toEqual({ ATTIO_ACCESS_TOKEN: "abc" });
    expect(
      mcpEnv(
        connection,
        config({ dealOwnerEmail: " Sales@Shop.com ", leadList: " Inbound leads " }),
      ),
    ).toEqual({
      ATTIO_ACCESS_TOKEN: "abc",
      ATTIO_DEFAULT_OWNER_EMAIL: "sales@shop.com",
      ATTIO_LEAD_LIST: "Inbound leads",
    });
  });
});
