import { readFileSync } from "node:fs";
import { describe, it, expect } from "vitest";
import {
  ACCOUNTS_SERVER_CALLBACK_PARAM,
  DESK_HOSTS,
  OAUTH_SCOPES,
  TOKEN_URL,
  checkConnection,
  deskUrlOf,
  orgIdOf,
  readConnection,
} from "./connection.js";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
  "hay-plugin": {
    network: { egress: string[] };
    oauthHosts: string[];
    credentials: Array<{ hosts: string[] }>;
  };
};

describe("accounts servers (Multi-DC)", () => {
  const { oauthHosts } = pkg["hay-plugin"];

  it("reads the accounts server from Zoho's callback parameter", () => {
    expect(ACCOUNTS_SERVER_CALLBACK_PARAM).toBe("accounts-server");
  });

  it("declares one accounts server per supported data center, the default one included", () => {
    expect(oauthHosts).toContain(new URL(TOKEN_URL).hostname);
    expect(oauthHosts).toHaveLength(DESK_HOSTS.length);
    expect(new Set(oauthHosts).size).toBe(oauthHosts.length);
    // Each Desk host has the accounts server of the same domain.
    expect([...oauthHosts].sort()).toEqual(
      DESK_HOSTS.map((host) => host.replace(/^desk\./, "accounts.")).sort(),
    );
    // Exact hosts only: core would also honour a `*.suffix`.
    expect(oauthHosts.every((host) => /^accounts\.[a-z.]+$/.test(host))).toBe(true);
  });
});

const config = (values: Record<string, unknown> = {}) => ({
  getOptional: <T = unknown>(key: string) => values[key] as T | undefined,
});
const auth = (credentials: Record<string, unknown> | null) => ({
  get: () => (credentials ? { methodId: "zoho-desk-oauth", credentials } : null),
});

function reply(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("deskUrlOf", () => {
  it("maps each data center's api_domain onto its Zoho Desk host", () => {
    expect(deskUrlOf("https://www.zohoapis.com")).toBe("https://desk.zoho.com");
    expect(deskUrlOf("https://www.zohoapis.eu/")).toBe("https://desk.zoho.eu");
    expect(deskUrlOf("https://api.zoho.in")).toBe("https://desk.zoho.in");
    expect(deskUrlOf("www.zohoapis.com.au")).toBe("https://desk.zoho.com.au");
    expect(deskUrlOf("https://www.zohoapis.ca")).toBe("https://desk.zohocloud.ca");
    expect(deskUrlOf(" HTTPS://WWW.ZOHOAPIS.SA ")).toBe("https://desk.zoho.sa");
    expect(deskUrlOf("https://desk.zoho.ae")).toBe("https://desk.zoho.ae");
  });

  it("refuses anything that is not a Zoho data center", () => {
    expect(deskUrlOf("https://evil.example")).toBeNull();
    expect(deskUrlOf("https://www.zohoapis.com.evil.example")).toBeNull();
    expect(deskUrlOf("https://user:pw@www.zohoapis.com")).toBeNull();
    expect(deskUrlOf("https://www.zohoapis.com:8443")).toBeNull();
    expect(deskUrlOf("https://www.zohoapis.com.cn")).toBeNull();
    expect(deskUrlOf("")).toBeNull();
    expect(deskUrlOf(42)).toBeNull();
  });

  it("matches the manifest's egress and credential hosts", () => {
    const manifest = pkg["hay-plugin"];
    expect(manifest.network.egress).toEqual(DESK_HOSTS);
    expect(manifest.credentials[0].hosts).toEqual(DESK_HOSTS);
  });

  it("asks only for the scopes the tools use, comma-separable, never delete", () => {
    expect(OAUTH_SCOPES).toContain("Desk.search.READ");
    expect(OAUTH_SCOPES.every((scope) => !scope.includes(",") && !scope.includes(" "))).toBe(true);
    expect(OAUTH_SCOPES.some((s) => s.endsWith(".DELETE") || s.endsWith(".ALL"))).toBe(false);
  });
});

describe("readConnection", () => {
  it("reads the token and data center from the connected account", () => {
    expect(
      readConnection(config(), auth({ accessToken: " tok ", api_domain: "https://www.zohoapis.eu" })),
    ).toEqual({ deskUrl: "https://desk.zoho.eu", accessToken: "tok" });
  });

  it("adds a numeric organization id from the settings", () => {
    expect(
      readConnection(
        config({ orgId: " 2389290 " }),
        auth({ accessToken: "tok", api_domain: "https://www.zohoapis.com" }),
      ),
    ).toEqual({ deskUrl: "https://desk.zoho.com", accessToken: "tok", orgId: "2389290" });
    expect(orgIdOf("acme")).toBeUndefined();
  });

  it("falls back to the config map, and says what is missing", () => {
    expect(
      readConnection(config({ accessToken: "tok", api_domain: "https://www.zohoapis.jp" }), auth(null)),
    ).toEqual({ deskUrl: "https://desk.zoho.jp", accessToken: "tok" });
    expect(readConnection(config(), auth(null))).toEqual({
      missing: "Zoho Desk is not connected yet. Click Connect in the plugin settings.",
    });
    expect(
      readConnection(config(), auth({ accessToken: "tok", api_domain: "https://x.example" })),
    ).toHaveProperty("missing");
  });
});

describe("checkConnection", () => {
  const connection = { deskUrl: "https://desk.zoho.eu", accessToken: "tok", orgId: "7" };

  it("reads the connected agent with the Zoho-oauthtoken and orgId headers", async () => {
    let seen: { url: string; init?: RequestInit } | undefined;
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      seen = { url, init };
      return reply(200, { firstName: "Hay", lastName: "Bot", emailId: "bot@shop.com" });
    }) as unknown as typeof fetch;
    expect(await checkConnection(connection, fetchImpl)).toBe("Hay Bot");
    expect(seen?.url).toBe("https://desk.zoho.eu/api/v1/myinfo");
    const headers = seen?.init?.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Zoho-oauthtoken tok");
    expect(headers.orgId).toBe("7");
  });

  it("turns failures into messages the merchant can act on", async () => {
    const answer = (status: number, body: unknown = { errorCode: "X" }) =>
      (async () => reply(status, body)) as unknown as typeof fetch;
    await expect(checkConnection(connection, answer(401))).rejects.toThrow(/Connect again/);
    await expect(
      checkConnection(connection, answer(403, { errorCode: "OAUTH_ORG_MISMATCH" })),
    ).rejects.toThrow(/organization ID/);
    await expect(checkConnection(connection, answer(403))).rejects.toThrow(/cannot use/);
    await expect(checkConnection(connection, answer(429))).rejects.toThrow(/limiting/);
    await expect(checkConnection(connection, answer(500))).rejects.toThrow(/status 500/);
    const down = (async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;
    await expect(checkConnection(connection, down)).rejects.toThrow(/Could not reach Zoho Desk/);
  });
});
