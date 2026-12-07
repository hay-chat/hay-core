import { describe, it, expect } from "vitest";
import { defaultAuthMode, getAuthMode, normalizeSubdomain, readConnection } from "./connection.js";

const config = (values: Record<string, unknown>) => ({
  getOptional: <T>(key: string) => values[key] as T | undefined,
});
const auth = (credentials: Record<string, unknown> | null) => ({
  get: () => (credentials ? { credentials } : null),
});
const NO_APP = {};

describe("auth mode", () => {
  it("defaults to OAuth only when the server has the Gorgias app", () => {
    expect(defaultAuthMode({ GORGIAS_CLIENT_ID: "abc" })).toBe("oauth");
    expect(defaultAuthMode({ GORGIAS_CLIENT_ID: " " })).toBe("apiKey");
    expect(defaultAuthMode({})).toBe("apiKey");
  });

  it("keeps the merchant's choice and ignores unknown values", () => {
    expect(getAuthMode(config({ authMode: "apiKey" }), { GORGIAS_CLIENT_ID: "abc" })).toBe(
      "apiKey",
    );
    expect(getAuthMode(config({ authMode: "other" }), { GORGIAS_CLIENT_ID: "abc" })).toBe("oauth");
  });
});

describe("normalizeSubdomain", () => {
  it("accepts the subdomain however it was typed", () => {
    expect(normalizeSubdomain("acme")).toBe("acme");
    expect(normalizeSubdomain(" ACME.gorgias.com ")).toBe("acme");
    expect(normalizeSubdomain("https://my-shop.gorgias.com/app/tickets")).toBe("my-shop");
  });

  it("rejects anything that is not a Gorgias subdomain", () => {
    expect(normalizeSubdomain("acme.zendesk.com")).toBeNull();
    expect(normalizeSubdomain("")).toBeNull();
    expect(normalizeSubdomain(undefined)).toBeNull();
    expect(normalizeSubdomain("-acme")).toBeNull();
  });
});

describe("readConnection", () => {
  it("builds HTTP Basic from the email and API key", () => {
    const result = readConnection(
      config({ authMode: "apiKey", shopDomain: "acme", email: " ana@acme.test ", apiKey: " key " }),
      auth(null),
      NO_APP,
    );
    expect(result).toEqual({
      ok: true,
      connection: {
        mode: "apiKey",
        subdomain: "acme",
        authorization: `Basic ${Buffer.from("ana@acme.test:key").toString("base64")}`,
      },
    });
  });

  it("uses the OAuth access token as a bearer token", () => {
    const result = readConnection(
      config({ authMode: "oauth", shopDomain: "acme" }),
      auth({ accessToken: "tok" }),
      NO_APP,
    );
    expect(result).toMatchObject({
      ok: true,
      connection: { mode: "oauth", authorization: "Bearer tok" },
    });
  });

  it("says what is missing", () => {
    expect(readConnection(config({ authMode: "apiKey" }), auth(null), NO_APP)).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/subdomain/),
    });
    expect(
      readConnection(
        config({ authMode: "apiKey", shopDomain: "acme", apiKey: "k" }),
        auth(null),
        NO_APP,
      ),
    ).toMatchObject({ ok: false, reason: expect.stringMatching(/email/) });
    expect(
      readConnection(
        config({ authMode: "apiKey", shopDomain: "acme", email: "a@b.co" }),
        auth(null),
        NO_APP,
      ),
    ).toMatchObject({ ok: false, reason: expect.stringMatching(/API key/) });
    expect(
      readConnection(config({ authMode: "oauth", shopDomain: "acme" }), auth(null), NO_APP),
    ).toMatchObject({ ok: false, reason: expect.stringMatching(/Connect/) });
  });
});
