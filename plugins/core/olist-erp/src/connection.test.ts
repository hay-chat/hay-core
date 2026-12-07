import { describe, it, expect } from "vitest";
import { checkConnection } from "./connection.js";

function fetchReturning(status: number, body: unknown = null) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const impl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return new Response(body === null ? null : JSON.stringify(body), { status });
  }) as typeof fetch;
  return { impl, calls };
}

describe("checkConnection", () => {
  it("reads the company account with the bearer token", async () => {
    const { impl, calls } = fetchReturning(200, { razaoSocial: "Loja Ltda", fantasia: "Loja" });
    expect(await checkConnection("tok", impl)).toBe("Loja");
    expect(calls[0].url).toBe("https://api.tiny.com.br/public-api/v3/info");
    expect(calls[0].init?.headers).toMatchObject({ Authorization: "Bearer tok" });
  });

  it("explains a rejected token, a plan without API access and throttling", async () => {
    await expect(checkConnection("tok", fetchReturning(401).impl)).rejects.toThrow(/Connect again/);
    await expect(checkConnection("tok", fetchReturning(403).impl)).rejects.toThrow(/plan/);
    await expect(checkConnection("tok", fetchReturning(429).impl)).rejects.toThrow(/limiting/);
    await expect(checkConnection("tok", fetchReturning(500).impl)).rejects.toThrow(/status 500/);
  });

  it("reports an unreachable API", async () => {
    const impl = (async () => {
      throw new Error("ENOTFOUND");
    }) as typeof fetch;
    await expect(checkConnection("tok", impl)).rejects.toThrow(
      "Could not reach Olist ERP: ENOTFOUND",
    );
  });
});
