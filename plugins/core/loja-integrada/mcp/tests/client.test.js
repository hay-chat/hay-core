import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
require("./fixtures");
const { mockFetch } = require("./harness");
const { liApi, liList, idFromUri } = require("../lib/client");

describe("liApi", () => {
  it("sends both keys in the documented Authorization format to api.awsli.com.br", async () => {
    const { calls } = mockFetch([{ method: "GET", path: "/v1/situacao", reply: () => ({ objects: [] }) }]);
    await liApi("GET", "/v1/situacao", { query: { limit: 5, offset: undefined } });
    expect(calls[0].url.origin).toBe("https://api.awsli.com.br");
    expect(calls[0].init.headers.Authorization).toBe("chave_api store-key aplicacao app-key");
    expect(calls[0].query.get("limit")).toBe("5");
    expect(calls[0].query.has("offset")).toBe(false);
  });

  it("does not replay a PUT that timed out", async () => {
    let n = 0;
    global.fetch = async () => {
      n += 1;
      throw new Error("The operation was aborted due to timeout");
    };
    const err = await liApi("PUT", "/v1/situacao/pedido/1", { body: { codigo: "pedido_cancelado" } }).catch((e) => e);
    expect(err.code).toBe("OUTCOME_UNKNOWN");
    expect(n).toBe(1);
  });

  it("retries a GET on a 5xx and then succeeds", async () => {
    let n = 0;
    mockFetch([
      { method: "GET", path: "/v1/situacao", reply: () => (++n < 2 ? { status: 503, body: {} } : { ok: 1 }) },
    ]);
    await expect(liApi("GET", "/v1/situacao")).resolves.toEqual({ ok: 1 });
    expect(n).toBe(2);
  });

  it("retries a write on 429 (never processed)", async () => {
    let n = 0;
    mockFetch([
      {
        method: "PUT",
        path: "/v1/situacao/pedido/1",
        reply: () => (++n < 2 ? { status: 429, body: {}, headers: { "Retry-After": "0.001" } } : { codigo: "x" }),
      },
    ]);
    await expect(liApi("PUT", "/v1/situacao/pedido/1", { body: {} })).resolves.toEqual({ codigo: "x" });
    expect(n).toBe(2);
  });

  it("carries the provider message on a 400", async () => {
    mockFetch([
      { method: "PUT", path: "/v1/situacao/pedido/1", reply: () => ({ status: 400, body: { error_message: "codigo inválido" } }) },
    ]);
    const err = await liApi("PUT", "/v1/situacao/pedido/1", { body: {} }).catch((e) => e);
    expect(err.code).toBe("BAD_INPUT");
    expect(err.message).toMatch(/codigo inválido/);
  });

  it("refuses to run without both keys", async () => {
    const saved = process.env.LOJA_INTEGRADA_APP_KEY;
    delete process.env.LOJA_INTEGRADA_APP_KEY;
    try {
      const err = await liApi("GET", "/v1/situacao").catch((e) => e);
      expect(err.code).toBe("INTERNAL");
    } finally {
      process.env.LOJA_INTEGRADA_APP_KEY = saved;
    }
  });
});

describe("liList / idFromUri", () => {
  it("reads Tastypie pages", async () => {
    mockFetch([{ method: "GET", path: "/v1/cliente", reply: () => ({ meta: { total_count: 7 }, objects: [{ id: 1 }] }) }]);
    await expect(liList("/v1/cliente")).resolves.toEqual({ items: [{ id: 1 }], total: 7 });
  });

  it("extracts ids from resource URIs", () => {
    expect(idFromUri("/api/v1/produto/198399254")).toBe("198399254");
    expect(idFromUri("/api/v1/produto/24/?id_externo=1")).toBe("24");
    expect(idFromUri(null)).toBeNull();
  });
});
