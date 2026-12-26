import { describe, it, expect, vi } from "vitest";
import plugin, { normalizeBaseUrl } from "./index.js";

const silent = { info() {}, warn() {}, error() {}, debug() {} };

describe("normalizeBaseUrl", () => {
  it("accepts https and drops a trailing slash or /rest", () => {
    expect(normalizeBaseUrl(" https://api.twenty.com/ ")).toBe("https://api.twenty.com");
    expect(normalizeBaseUrl("https://crm.example.com/twenty/rest/")).toBe(
      "https://crm.example.com/twenty",
    );
    expect(normalizeBaseUrl("https://crm.example.com/?a=1#b")).toBe("https://crm.example.com");
  });

  it.each([
    "http://crm.example.com",
    "http://169.254.169.254",
    "ftp://crm.example.com",
    "https://user:pass@crm.example.com",
    "crm.example.com",
    "",
  ])("refuses %j", (raw) => {
    expect(() => normalizeBaseUrl(raw)).toThrow("Twenty API URL must be");
  });
});

describe("onValidateAuth", () => {
  it("does not repeat the response body in its error", async () => {
    vi.stubGlobal("fetch", async () => new Response("internal-detail", { status: 500 }));
    const run = plugin({ logger: silent } as any).onValidateAuth!({
      logger: silent,
      auth: { get: () => ({}) },
      config: { get: (k: string) => (k === "baseUrl" ? "https://crm.example.com" : "key") },
    } as any);
    await expect(run).rejects.toThrow(/^API request failed with status 500$/);
    vi.unstubAllGlobals();
  });
});
