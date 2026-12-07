import { describe, it, expect } from "vitest";
import { checkConnection } from "./connection.js";

function fetchReturning(status: number, body: unknown = null) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const impl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    const text = body === null ? null : JSON.stringify(body);
    return new Response(status === 204 ? null : text, { status });
  }) as typeof fetch;
  return { impl, calls };
}

const fault = (message: string) => ({ faultstring: `ERROR: ${message}`, faultcode: "SOAP-ENV:Client-101" });

describe("checkConnection", () => {
  it("lists one company with the keys in the JSON body", async () => {
    const { impl, calls } = fetchReturning(200, {
      empresas_cadastro: [{ razao_social: "Loja Ltda", nome_fantasia: "Loja" }],
    });
    expect(await checkConnection("key", "secret", impl)).toBe("Loja");
    expect(calls[0].url).toBe("https://app.omie.com.br/api/v1/geral/empresas/");
    expect(calls[0].init?.method).toBe("POST");
    expect(JSON.parse(String(calls[0].init?.body))).toEqual({
      call: "ListarEmpresas",
      app_key: "key",
      app_secret: "secret",
      param: [{ pagina: 1, registros_por_pagina: 1 }],
    });
  });

  it("explains wrong keys, a missing API add-on, a block and throttling", async () => {
    await expect(
      checkConnection("k", "s", fetchReturning(500, fault("A chave de acesso não é válida.")).impl),
    ).rejects.toThrow(/Copy them again/);
    await expect(checkConnection("k", "s", fetchReturning(406).impl)).rejects.toThrow(/not have the API add-on/);
    await expect(checkConnection("k", "s", fetchReturning(204).impl)).rejects.toThrow(/not active/);
    await expect(checkConnection("k", "s", fetchReturning(425).impl)).rejects.toThrow(/30 minutes/);
    await expect(checkConnection("k", "s", fetchReturning(429).impl)).rejects.toThrow(/limiting/);
    await expect(checkConnection("k", "s", fetchReturning(502).impl)).rejects.toThrow(/status 502/);
  });

  it("accepts the keys when Omie only refuses a repeated check", async () => {
    const { impl } = fetchReturning(500, fault("Consumo redundante detectado."));
    expect(await checkConnection("k", "s", impl)).toBeNull();
  });

  it("reports an unreachable API", async () => {
    const impl = (async () => {
      throw new Error("ENOTFOUND");
    }) as typeof fetch;
    await expect(checkConnection("k", "s", impl)).rejects.toThrow("Could not reach Omie: ENOTFOUND");
  });
});
