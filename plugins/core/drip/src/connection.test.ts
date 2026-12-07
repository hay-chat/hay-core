import { afterEach, describe, expect, it, vi } from "vitest";
import { accountId, apiToken, basicAuth, checkAccount } from "./connection.js";

const config = (values: Record<string, unknown>) => ({
  getOptional: <T>(key: string) => values[key] as T | undefined,
});

describe("credentials", () => {
  it("cleans a pasted API token", () => {
    expect(apiToken(config({ apiToken: "  abc123 " }))).toBe("abc123");
    expect(apiToken(config({ apiToken: "Basic abc123:" }))).toBe("abc123");
    expect(apiToken(config({}))).toBe("");
  });

  it("reads the account ID from the number or a dashboard URL", () => {
    expect(accountId(config({ accountId: " 9999999 " }))).toBe("9999999");
    expect(accountId(config({ accountId: 9999999 }))).toBe("9999999");
    expect(accountId(config({ accountId: "https://www.getdrip.com/9999999/dashboard" }))).toBe(
      "9999999",
    );
    expect(accountId(config({ accountId: "my store" }))).toBe("");
  });

  it("builds Basic auth with the token as username and an empty password", () => {
    expect(basicAuth("abc")).toBe(`Basic ${Buffer.from("abc:").toString("base64")}`);
  });
});

describe("checkAccount", () => {
  afterEach(() => vi.unstubAllGlobals());
  const respond = (status: number, body: unknown = {}) =>
    vi.fn().mockResolvedValue(new Response(JSON.stringify(body), { status }));

  it("fetches the account with the token and returns its name", async () => {
    const fetch = respond(200, { accounts: [{ id: "9999999", name: "Acme" }] });
    vi.stubGlobal("fetch", fetch);
    await expect(checkAccount("abc", "9999999")).resolves.toBe("Acme");
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe("https://api.getdrip.com/v2/accounts/9999999");
    expect(init.headers.Authorization).toBe(basicAuth("abc"));
    expect(init.headers["User-Agent"]).not.toMatch(/hay/i);
  });

  it("explains a rejected token without echoing it", async () => {
    vi.stubGlobal("fetch", respond(401));
    const message = await checkAccount("tok-secret", "9999999").then(
      () => "",
      (e: Error) => e.message,
    );
    expect(message).toMatch(/rejected the API token/);
    expect(message).not.toMatch(/tok-secret/);
  });

  it("explains a wrong account ID", async () => {
    vi.stubGlobal("fetch", respond(404));
    await expect(checkAccount("abc", "123")).rejects.toThrow(/cannot open Drip account 123/);
  });

  it("asks for missing values before calling Drip", async () => {
    const fetch = respond(200);
    vi.stubGlobal("fetch", fetch);
    await expect(checkAccount("", "9999999")).rejects.toThrow(/API token/);
    await expect(checkAccount("abc", "")).rejects.toThrow(/account ID/);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("reports an unreachable Drip", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("ENOTFOUND")));
    await expect(checkAccount("abc", "9999999")).rejects.toThrow(/Could not reach Drip/);
  });
});
