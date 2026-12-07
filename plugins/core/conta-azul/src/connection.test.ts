import { describe, it, expect } from "vitest";
import { checkConnection, connectionError, readAccessToken } from "./connection.js";

const auth = (credentials: Record<string, unknown> | null) => ({
  get: () => (credentials ? { credentials } : null),
});

function reply(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

describe("readAccessToken", () => {
  it("reads the connected account's token and drops a copied Bearer prefix", () => {
    expect(readAccessToken(auth({ accessToken: "  Bearer abc.def " }))).toBe("abc.def");
  });

  it("is null before the account is connected", () => {
    expect(readAccessToken(auth(null))).toBeNull();
    expect(readAccessToken(auth({}))).toBeNull();
    expect(readAccessToken(auth({ accessToken: " " }))).toBeNull();
  });
});

describe("checkConnection", () => {
  it("reads the connected company with the bearer token", async () => {
    let seen: { url: string; headers: Record<string, string> } | null = null;
    const fetchImpl = (async (url: string, init: { headers: Record<string, string> }) => {
      seen = { url, headers: init.headers };
      return reply(200, { razao_social: "Oficina Ltda", nome_fantasia: "Oficina" });
    }) as unknown as typeof fetch;
    expect(await checkConnection("tok", fetchImpl)).toBe("Oficina");
    expect(seen).toEqual({
      url: "https://api-v2.contaazul.com/v1/pessoas/conta-conectada",
      headers: { Authorization: "Bearer tok", Accept: "application/json" },
    });
  });

  it("turns a refusal into a sentence the merchant can act on", async () => {
    const fetchImpl = (async () => reply(401, { error: "invalid_token" })) as unknown as typeof fetch;
    await expect(checkConnection("tok", fetchImpl)).rejects.toThrow(/Connect again/);
  });

  it("reports an unreachable API", async () => {
    const fetchImpl = (async () => {
      throw new Error("ECONNRESET");
    }) as unknown as typeof fetch;
    await expect(checkConnection("tok", fetchImpl)).rejects.toThrow("Could not reach Conta Azul: ECONNRESET");
  });
});

describe("connectionError", () => {
  it("tells the merchant what to do for each failure", () => {
    expect(connectionError(401)).toMatch(/Connect again/);
    expect(connectionError(403)).toMatch(/administrator user/);
    expect(connectionError(429)).toMatch(/Try again in a minute/);
    expect(connectionError(500)).toBe("Conta Azul answered with status 500. Try again later.");
  });
});
