import { readFileSync } from "node:fs";
import { describe, it, expect } from "vitest";
import {
  API_HOSTS,
  OAUTH_SCOPES,
  apiDomainOf,
  checkConnection,
  readConnection,
} from "./connection.js";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
  "hay-plugin": { network: { egress: string[] }; credentials: Array<{ hosts: string[] }> };
};

const config = (values: Record<string, unknown> = {}) => ({
  getOptional: <T = unknown>(key: string) => values[key] as T | undefined,
});
const auth = (credentials: Record<string, unknown> | null) => ({
  get: () => (credentials ? { methodId: "hay-plugin-zoho-crm-oauth", credentials } : null),
});

function reply(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("apiDomainOf", () => {
  it("accepts every Zoho data center's API host", () => {
    expect(apiDomainOf("https://www.zohoapis.com")).toBe("https://www.zohoapis.com");
    expect(apiDomainOf("https://www.zohoapis.eu/")).toBe("https://www.zohoapis.eu");
    expect(apiDomainOf("www.zohoapis.com.au")).toBe("https://www.zohoapis.com.au");
    expect(apiDomainOf(" HTTPS://WWW.ZOHOAPIS.IN ")).toBe("https://www.zohoapis.in");
  });

  it("refuses anything that is not a Zoho API host", () => {
    expect(apiDomainOf("https://evil.example")).toBeNull();
    expect(apiDomainOf("https://www.zohoapis.com.evil.example")).toBeNull();
    expect(apiDomainOf("https://user:pw@www.zohoapis.com")).toBeNull();
    expect(apiDomainOf("https://www.zohoapis.com:8443")).toBeNull();
    expect(apiDomainOf("")).toBeNull();
    expect(apiDomainOf(42)).toBeNull();
  });

  it("matches the manifest's egress and credential hosts", () => {
    const manifest = pkg["hay-plugin"];
    expect(manifest.network.egress).toEqual(API_HOSTS);
    expect(manifest.credentials[0].hosts).toEqual(API_HOSTS);
  });

  it("asks only for the scopes the tools use, comma-separable", () => {
    expect(OAUTH_SCOPES).toContain("ZohoSearch.securesearch.READ");
    expect(OAUTH_SCOPES.every((scope) => !scope.includes(",") && !scope.includes(" "))).toBe(true);
    expect(OAUTH_SCOPES.some((scope) => scope.endsWith(".DELETE") || scope.endsWith(".ALL"))).toBe(
      false,
    );
  });
});

describe("readConnection", () => {
  it("reads the token and api_domain from the connected account", () => {
    expect(
      readConnection(
        config(),
        auth({ accessToken: " tok ", api_domain: "https://www.zohoapis.eu" }),
      ),
    ).toEqual({ apiDomain: "https://www.zohoapis.eu", accessToken: "tok" });
  });

  it("falls back to the config map", () => {
    expect(
      readConnection(
        config({ accessToken: "tok", api_domain: "https://www.zohoapis.jp" }),
        auth(null),
      ),
    ).toEqual({ apiDomain: "https://www.zohoapis.jp", accessToken: "tok" });
  });

  it("says what is missing", () => {
    expect(readConnection(config(), auth(null))).toEqual({
      missing: "Zoho CRM is not connected yet. Click Connect in the plugin settings.",
    });
    expect(
      readConnection(config(), auth({ accessToken: "tok", api_domain: "https://x.example" })),
    ).toEqual({
      missing: "The Zoho CRM connection did not report a known data center. Connect again.",
    });
  });
});

describe("checkConnection", () => {
  const connection = { apiDomain: "https://www.zohoapis.eu", accessToken: "tok" };

  it("reads the org on the account's data center with the Zoho-oauthtoken header", async () => {
    let seen: { url: string; init?: RequestInit } | undefined;
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      seen = { url, init };
      return reply(200, { org: [{ company_name: "Acme CRM" }] });
    }) as unknown as typeof fetch;
    expect(await checkConnection(connection, fetchImpl)).toBe("Acme CRM");
    expect(seen?.url).toBe("https://www.zohoapis.eu/crm/v8/org");
    expect((seen?.init?.headers as Record<string, string>).Authorization).toBe(
      "Zoho-oauthtoken tok",
    );
  });

  it("turns failures into messages the merchant can act on", async () => {
    const answer = (status: number) =>
      (async () => reply(status, { code: "X" })) as unknown as typeof fetch;
    await expect(checkConnection(connection, answer(401))).rejects.toThrow(/Connect again/);
    await expect(checkConnection(connection, answer(403))).rejects.toThrow(/cannot read/);
    await expect(checkConnection(connection, answer(429))).rejects.toThrow(/limiting/);
    await expect(checkConnection(connection, answer(500))).rejects.toThrow(/status 500/);
    const down = (async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;
    await expect(checkConnection(connection, down)).rejects.toThrow(/Could not reach Zoho CRM/);
  });
});
