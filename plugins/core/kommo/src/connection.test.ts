import { describe, it, expect } from "vitest";
import { apiBaseUrl, readConnection } from "./connection.js";

const config = (values: Record<string, unknown>) => ({
  getOptional: <T>(key: string) => values[key] as T | undefined,
});

describe("apiBaseUrl", () => {
  it("accepts a bare subdomain, a host or a pasted URL", () => {
    expect(apiBaseUrl("acme")).toBe("https://acme.kommo.com");
    expect(apiBaseUrl(" Acme.kommo.com ")).toBe("https://acme.kommo.com");
    expect(apiBaseUrl("https://acme.kommo.com/leads/pipeline/1")).toBe("https://acme.kommo.com");
  });

  it("refuses anything that is not a kommo.com account host", () => {
    expect(apiBaseUrl("evil.example.com")).toBeNull();
    expect(apiBaseUrl("https://acme.kommo.com.evil.io")).toBeNull();
    expect(apiBaseUrl("https://user:pw@acme.kommo.com")).toBeNull();
    expect(apiBaseUrl("https://acme.kommo.com:8443")).toBeNull();
    expect(apiBaseUrl("a.b.kommo.com")).toBeNull();
    expect(apiBaseUrl("www.kommo.com")).toBeNull();
    expect(apiBaseUrl("")).toBeNull();
    expect(apiBaseUrl(undefined)).toBeNull();
  });
});

describe("readConnection", () => {
  it("returns the account host and the token without a Bearer prefix", () => {
    expect(readConnection(config({ subdomain: "acme", accessToken: " Bearer abc.def " }))).toEqual({
      baseUrl: "https://acme.kommo.com",
      token: "abc.def",
    });
  });

  it("says what is missing", () => {
    expect(readConnection(config({ accessToken: "t" }))).toEqual({
      missing: expect.stringMatching(/subdomain is required/),
    });
    expect(readConnection(config({ subdomain: "acme" }))).toEqual({
      missing: "The Kommo long-lived token is required.",
    });
  });
});
