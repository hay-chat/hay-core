import { describe, it, expect } from "vitest";
import { cleanPropertyId, defaultAuthMode, getAuthMode, readConnection } from "./connection.js";

const config = (values: Record<string, unknown>) => ({
  getOptional: <T>(key: string) => values[key] as T | undefined,
});
const auth = (credentials: Record<string, unknown> | null) => ({
  get: () => (credentials ? { methodId: "cloudbeds-oauth", credentials } : null),
});

describe("auth mode", () => {
  it("defaults to OAuth only when the server has the Cloudbeds app", () => {
    expect(defaultAuthMode({ CLOUDBEDS_CLIENT_ID: "live_abc" })).toBe("oauth");
    expect(defaultAuthMode({ CLOUDBEDS_CLIENT_ID: " " })).toBe("apiKey");
    expect(defaultAuthMode({})).toBe("apiKey");
  });

  it("keeps the merchant's choice and ignores unknown values", () => {
    const env = { CLOUDBEDS_CLIENT_ID: "live_abc" };
    expect(getAuthMode(config({ authMode: "apiKey" }), env)).toBe("apiKey");
    expect(getAuthMode(config({ authMode: "oauth" }), {})).toBe("oauth");
    expect(getAuthMode(config({ authMode: "token" }), env)).toBe("oauth");
  });
});

describe("cleanPropertyId", () => {
  it("accepts digits only", () => {
    expect(cleanPropertyId(" 200123 ")).toBe("200123");
    expect(cleanPropertyId(200123)).toBe("200123");
    expect(cleanPropertyId("")).toBeUndefined();
    expect(cleanPropertyId("hotel-1")).toBeNull();
  });
});

describe("readConnection", () => {
  it("uses the OAuth access token of the connected account", () => {
    const connection = readConnection(
      config({ authMode: "oauth" }),
      auth({ accessToken: "Bearer at-1" }),
      {},
    );
    expect(connection).toEqual({ mode: "oauth", token: "at-1", propertyId: undefined });
  });

  it("says what is missing before the OAuth flow ran", () => {
    expect(readConnection(config({ authMode: "oauth" }), auth(null), {})).toEqual({
      missing: "Cloudbeds is not connected yet. Click Connect in the plugin settings.",
    });
  });

  it("uses the pasted API key and the chosen property", () => {
    const connection = readConnection(
      config({ authMode: "apiKey", apiKey: " cbat_123 ", propertyId: "200123" }),
      auth(null),
      {},
    );
    expect(connection).toEqual({ mode: "apiKey", token: "cbat_123", propertyId: "200123" });
  });

  it("refuses a missing key and a property id that is not a number", () => {
    expect(readConnection(config({ authMode: "apiKey" }), auth(null), {})).toEqual({
      missing: "The Cloudbeds API key is required.",
    });
    expect(
      readConnection(
        config({ authMode: "apiKey", apiKey: "cbat_1", propertyId: "x" }),
        auth(null),
        {},
      ),
    ).toMatchObject({ missing: expect.stringMatching(/Property ID/) });
  });
});
