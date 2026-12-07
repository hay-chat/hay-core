import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { caGet, caGetOrNull, ContaAzulApiError } = require("../lib/client");
const { response } = require("./harness");

async function failure(promise) {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  throw new Error("expected the call to fail");
}

beforeEach(() => {
  process.env.CONTA_AZUL_ACCESS_TOKEN = "tok";
  process.env.CONTA_AZUL_MIN_INTERVAL_MS = "0";
});

describe("caGet", () => {
  it("sends the bearer token and repeats array filters", async () => {
    let seen;
    global.fetch = async (url, init) => {
      seen = { url: String(url), init };
      return response(200, { itens: [] });
    };
    expect(await caGet("/v1/venda/busca", { ids_clientes: ["a", "b"], termo_busca: "", pagina: 1 })).toEqual({ itens: [] });
    expect(seen.url).toBe("https://api-v2.contaazul.com/v1/venda/busca?ids_clientes=a&ids_clientes=b&pagina=1");
    expect(seen.init.method).toBe("GET");
    expect(seen.init.headers).toEqual({ Authorization: "Bearer tok", Accept: "application/json" });
  });

  it("refuses to call without a token", async () => {
    let called = false;
    global.fetch = async () => {
      called = true;
      return response(200, {});
    };
    delete process.env.CONTA_AZUL_ACCESS_TOKEN;
    const err = await failure(caGet("/v1/produtos"));
    expect(err.code).toBe("INTERNAL");
    expect(called).toBe(false);
  });

  it("spaces requests to stay under 10 per second", async () => {
    process.env.CONTA_AZUL_MIN_INTERVAL_MS = "60";
    const starts = [];
    global.fetch = async () => {
      starts.push(Date.now());
      return response(200, {});
    };
    await Promise.all([caGet("/a"), caGet("/b"), caGet("/c")]);
    expect(starts[1] - starts[0]).toBeGreaterThanOrEqual(45);
    expect(starts[2] - starts[1]).toBeGreaterThanOrEqual(45);
  });

  it("retries a 429 with a short Retry-After, then reports RATE_LIMITED", async () => {
    let n = 0;
    global.fetch = async () => {
      n += 1;
      return response(429, { error: "too_many_requests" }, { "retry-after": "0.01" });
    };
    const err = await failure(caGet("/v1/pessoas"));
    expect(n).toBe(3);
    expect(err).toBeInstanceOf(ContaAzulApiError);
    expect(err).toMatchObject({ code: "RATE_LIMITED", retryable: true, status: 429 });
  });

  it("does not sleep through a long Retry-After", async () => {
    let n = 0;
    global.fetch = async () => {
      n += 1;
      return response(429, { error: "too_many_requests" }, { "retry-after": "60" });
    };
    const err = await failure(caGet("/v1/pessoas"));
    expect(n).toBe(1);
    expect(err.code).toBe("RATE_LIMITED");
    expect(err.message).toMatch(/600 per minute/);
  });

  it("retries a request that timed out", async () => {
    let n = 0;
    global.fetch = async () => {
      n += 1;
      if (n === 1) throw new Error("The operation was aborted due to timeout");
      return response(200, { id: 1 });
    };
    expect(await caGet("/v1/produtos/1")).toEqual({ id: 1 });
    expect(n).toBe(2);
  });

  it("maps 401 and 403 to reconnect instructions without retrying", async () => {
    let n = 0;
    global.fetch = async () => {
      n += 1;
      return response(401, { error: "invalid_token", error_description: "O access token fornecido é inválido ou expirou." });
    };
    const unauthorized = await failure(caGet("/v1/pessoas"));
    expect(unauthorized).toMatchObject({ code: "AUTH_FAILED", retryable: false, status: 401 });
    expect(n).toBe(1);

    global.fetch = async () => response(403, { error: "Forbidden" });
    const forbidden = await failure(caGet("/v1/venda/busca"));
    expect(forbidden.code).toBe("SCOPE_MISSING");
  });

  it("relays the route's message and hides HTML error pages", async () => {
    global.fetch = async () => response(400, { error: "tamanho_pagina inválido" });
    expect((await failure(caGet("/v1/pessoas"))).message).toBe("Conta Azul refused: tamanho_pagina inválido");
    global.fetch = async () => response(400, "<!DOCTYPE html><html>...</html>");
    expect((await failure(caGet("/nope"))).message).toBe("Conta Azul answered HTTP 400.");
  });

  it("answers null for a 404 when asked", async () => {
    global.fetch = async () => response(404, { error: "Pessoa não encontrada" });
    expect(await caGetOrNull("/v1/pessoas/x")).toBeNull();
    const err = await failure(caGet("/v1/pessoas/x"));
    expect(err).toMatchObject({ code: "NOT_FOUND", notFound: true });
    expect(err.message).toBe("Conta Azul refused: Pessoa não encontrada");
  });
});
