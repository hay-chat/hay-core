import { describe, it, expect } from "vitest";
import { checkApiKey } from "../src/index";

function reply(status: number, body: unknown = {}): typeof fetch {
  return (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
}

describe("checkApiKey", () => {
  it("calls GET /v3/account with the api-key header and returns the company", async () => {
    let seen: { url: string; key: string | null } | null = null;
    const fetchImpl = (async (url: string, init: RequestInit) => {
      seen = { url, key: new Headers(init.headers).get("api-key") };
      return new Response(JSON.stringify({ companyName: "Acme" }), { status: 200 });
    }) as unknown as typeof fetch;
    await expect(checkApiKey(" xkeysib-abc ", fetchImpl)).resolves.toBe("Acme");
    expect(seen).toEqual({ url: "https://api.brevo.com/v3/account", key: "xkeysib-abc" });
  });

  it("asks for a key when it is empty", async () => {
    await expect(checkApiKey("  ", reply(200))).rejects.toThrow(/Enter your Brevo API key/);
  });

  it("explains a rejected key, including the IP block", async () => {
    await expect(checkApiKey("k", reply(401))).rejects.toThrow(/Authorized IPs/);
  });

  it("reports other failures with the status", async () => {
    await expect(checkApiKey("k", reply(503))).rejects.toThrow(/HTTP 503/);
  });

  it("reports an unreachable Brevo", async () => {
    const down = (async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;
    await expect(checkApiKey("k", down)).rejects.toThrow(/Could not reach Brevo/);
  });
});
