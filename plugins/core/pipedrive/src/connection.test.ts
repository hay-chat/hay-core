import { describe, it, expect } from "vitest";
import {
  apiBaseUrl,
  authHeaders,
  defaultAuthMode,
  getAuthMode,
  readConnection,
} from "./connection.js";

const config = (values: Record<string, unknown>) => ({
  getOptional: <T>(key: string) => values[key] as T | undefined,
});
const auth = (credentials: Record<string, unknown> | null) => ({
  get: () => (credentials ? { methodId: "hay-plugin-pipedrive-oauth", credentials } : null),
});

describe("auth mode", () => {
  it("defaults to OAuth only when the server has the Pipedrive app", () => {
    expect(defaultAuthMode({ PIPEDRIVE_CLIENT_ID: "abc" })).toBe("oauth");
    expect(defaultAuthMode({ PIPEDRIVE_CLIENT_ID: " " })).toBe("token");
    expect(defaultAuthMode({})).toBe("token");
  });

  it("keeps the merchant's choice and ignores unknown values", () => {
    const env = { PIPEDRIVE_CLIENT_ID: "abc" };
    expect(getAuthMode(config({ authMode: "token" }), env)).toBe("token");
    expect(getAuthMode(config({ authMode: "oauth" }), {})).toBe("oauth");
    expect(getAuthMode(config({ authMode: "other" }), env)).toBe("oauth");
  });
});

describe("apiBaseUrl", () => {
  it("accepts a bare company name, a host or a pasted URL", () => {
    expect(apiBaseUrl("acme")).toBe("https://acme.pipedrive.com");
    expect(apiBaseUrl(" Acme.pipedrive.com ")).toBe("https://acme.pipedrive.com");
    expect(apiBaseUrl("https://acme.pipedrive.com/api/v1/")).toBe("https://acme.pipedrive.com");
  });

  it("refuses anything that is not a pipedrive.com company host", () => {
    expect(apiBaseUrl("evil.example.com")).toBeNull();
    expect(apiBaseUrl("https://acme.pipedrive.com.evil.io")).toBeNull();
    expect(apiBaseUrl("https://user:pw@acme.pipedrive.com")).toBeNull();
    expect(apiBaseUrl("https://acme.pipedrive.com:8443")).toBeNull();
    expect(apiBaseUrl("a.b.pipedrive.com")).toBeNull();
    expect(apiBaseUrl("")).toBeNull();
    expect(apiBaseUrl(undefined)).toBeNull();
  });
});

describe("readConnection", () => {
  it("uses the OAuth token and the api_domain from the token response", () => {
    const connection = readConnection(
      config({ authMode: "oauth" }),
      auth({ accessToken: "tok", api_domain: "https://acme.pipedrive.com" }),
    );
    expect(connection).toEqual({
      mode: "oauth",
      baseUrl: "https://acme.pipedrive.com",
      accessToken: "tok",
    });
    if ("missing" in connection) throw new Error("expected a connection");
    expect(authHeaders(connection)).toEqual({ Authorization: "Bearer tok" });
  });

  it("falls back to the credentials core merged into the config", () => {
    const connection = readConnection(
      config({ authMode: "oauth", accessToken: "tok", api_domain: "acme.pipedrive.com" }),
      auth(null),
    );
    expect(connection).toMatchObject({ mode: "oauth", baseUrl: "https://acme.pipedrive.com" });
  });

  it("says what is missing in OAuth mode", () => {
    expect(readConnection(config({ authMode: "oauth" }), auth(null))).toEqual({
      missing: expect.stringMatching(/not connected/),
    });
    expect(readConnection(config({ authMode: "oauth" }), auth({ accessToken: "tok" }))).toEqual({
      missing: expect.stringMatching(/company domain/),
    });
  });

  it("uses the API token and company domain in token mode", () => {
    const connection = readConnection(
      config({ authMode: "token", apiToken: " abc123 ", companyDomain: "acme" }),
      auth(null),
    );
    expect(connection).toEqual({
      mode: "token",
      baseUrl: "https://acme.pipedrive.com",
      apiToken: "abc123",
    });
    if ("missing" in connection) throw new Error("expected a connection");
    expect(authHeaders(connection)).toEqual({ "x-api-token": "abc123" });
  });

  it("asks for the token and the company domain in token mode", () => {
    expect(readConnection(config({ authMode: "token" }), auth(null))).toEqual({
      missing: expect.stringMatching(/API token/),
    });
    expect(readConnection(config({ authMode: "token", apiToken: "abc" }), auth(null))).toEqual({
      missing: expect.stringMatching(/company domain/),
    });
  });
});
