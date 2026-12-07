import { describe, it, expect } from "vitest";
import {
  checkDocsKey,
  checkInboxAccess,
  defaultAuthMode,
  getAuthMode,
  mintAppToken,
  readAccessToken,
} from "./connection.js";

const config = (values: Record<string, unknown>) => ({
  getOptional: <T>(key: string) => values[key] as T | undefined,
});

function stub(status: number, body: unknown) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return new Response(JSON.stringify(body), { status });
  }) as typeof fetch;
  return { calls, fetchImpl };
}

describe("auth mode", () => {
  it("defaults to OAuth only when the server has the Help Scout app", () => {
    expect(defaultAuthMode({ HELPSCOUT_CLIENT_ID: "abc" })).toBe("oauth");
    expect(defaultAuthMode({ HELPSCOUT_CLIENT_ID: " " })).toBe("app");
    expect(defaultAuthMode({})).toBe("app");
  });

  it("keeps the merchant's choice and ignores unknown values", () => {
    const env = { HELPSCOUT_CLIENT_ID: "abc" };
    expect(getAuthMode(config({ authMode: "app" }), env)).toBe("app");
    expect(getAuthMode(config({ authMode: "other" }), env)).toBe("oauth");
  });

  it("reads the access token without a copied Bearer prefix", () => {
    expect(readAccessToken(config({ accessToken: " Bearer abc " }))).toBe("abc");
    expect(readAccessToken(config({}))).toBe("");
  });
});

describe("mintAppToken", () => {
  it("posts the client-credentials grant form-encoded", async () => {
    const { calls, fetchImpl } = stub(200, { access_token: "t", expires_in: 172800 });
    expect(await mintAppToken("id", "secret", fetchImpl)).toBe("t");
    expect(calls[0].url).toBe("https://api.helpscout.net/v2/oauth2/token");
    expect(String(calls[0].init?.body)).toBe(
      "grant_type=client_credentials&client_id=id&client_secret=secret",
    );
  });

  it("explains rejected app credentials", async () => {
    const { fetchImpl } = stub(401, { error: "invalid_client" });
    await expect(mintAppToken("id", "bad", fetchImpl)).rejects.toThrow(/App ID or App Secret/);
  });
});

describe("checkInboxAccess", () => {
  it("passes when the user can use at least one inbox", async () => {
    const { calls, fetchImpl } = stub(200, { _embedded: { mailboxes: [{ id: 1 }] } });
    expect(await checkInboxAccess("t", "oauth", fetchImpl)).toBe(1);
    expect((calls[0].init?.headers as Record<string, string>).Authorization).toBe("Bearer t");
  });

  it("fails with a next step on 401, 403 and no inbox", async () => {
    await expect(checkInboxAccess("t", "oauth", stub(401, {}).fetchImpl)).rejects.toThrow(
      /Connect again/,
    );
    await expect(checkInboxAccess("t", "app", stub(403, {}).fetchImpl)).rejects.toThrow(
      /API access/,
    );
    await expect(
      checkInboxAccess("t", "app", stub(200, { _embedded: { mailboxes: [] } }).fetchImpl),
    ).rejects.toThrow(/cannot access any inbox/);
  });
});

describe("checkDocsKey", () => {
  it("sends the key as the Basic-auth username and explains a rejected key", async () => {
    const ok = stub(200, { collections: { items: [] } });
    await checkDocsKey("k", ok.fetchImpl);
    expect((ok.calls[0].init?.headers as Record<string, string>).Authorization).toBe(
      `Basic ${Buffer.from("k:X").toString("base64")}`,
    );
    await expect(checkDocsKey("k", stub(401, {}).fetchImpl)).rejects.toThrow(/Docs API key/);
  });
});
