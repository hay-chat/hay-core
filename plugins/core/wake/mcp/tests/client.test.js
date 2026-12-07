import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
require("./fixtures");
const { mockFetch } = require("./harness");
const { wakeGet, wakeGetWithHeaders } = require("../lib/client");

describe("wakeGet", () => {
  it("sends the token as Basic to api.fbits.net and drops empty query values", async () => {
    const { calls } = mockFetch([{ method: "GET", path: "/loja", reply: () => ({ nome: "Loja" }) }]);
    await expect(wakeGet("/loja", { a: 1, b: undefined, c: "" })).resolves.toEqual({ nome: "Loja" });
    expect(calls[0].url.origin).toBe("https://api.fbits.net");
    expect(calls[0].init.headers.Authorization).toBe("Basic store-token");
    expect(calls[0].query.get("a")).toBe("1");
    expect(calls[0].query.has("b")).toBe(false);
    expect(calls[0].query.has("c")).toBe(false);
  });

  it("returns response headers for cursor paging", async () => {
    mockFetch([
      { method: "GET", path: "/produtos", reply: () => ({ status: 200, body: [], headers: { "X-Total-Count": "7" } }) },
    ]);
    const { headers } = await wakeGetWithHeaders("/produtos");
    expect(headers.get("x-total-count")).toBe("7");
  });

  it("maps 401 to AUTH_FAILED with how to fix the token", async () => {
    mockFetch([{ method: "GET", path: "/loja", reply: () => ({ status: 401, body: {} }) }]);
    const err = await wakeGet("/loja").catch((e) => e);
    expect(err.code).toBe("AUTH_FAILED");
    expect(err.message).toMatch(/Integrações → Tokens/);
  });

  it("maps 403 to SCOPE_MISSING", async () => {
    mockFetch([{ method: "GET", path: "/loja", reply: () => ({ status: 403, body: {} }) }]);
    const err = await wakeGet("/loja").catch((e) => e);
    expect(err.code).toBe("SCOPE_MISSING");
  });

  it("maps 404 and Wake's not-found codes to NOT_FOUND", async () => {
    mockFetch([
      { method: "GET", path: "/a", reply: () => ({ status: 404, body: "Nenhum produto encontrado" }) },
      { method: "GET", path: "/b", reply: () => ({ status: 422, body: { resultadoOperacao: false, codigo: 1509, mensagem: "Usuário inexistente" } }) },
    ]);
    expect((await wakeGet("/a").catch((e) => e)).code).toBe("NOT_FOUND");
    const b = await wakeGet("/b").catch((e) => e);
    expect(b.code).toBe("NOT_FOUND");
    expect(b.wakeCode).toBe(1509);
  });

  it("carries Wake's mensagem on other 422s", async () => {
    mockFetch([
      { method: "GET", path: "/x", reply: () => ({ status: 422, body: { resultadoOperacao: false, codigo: 1510, mensagem: "Campo preenchido incorretamente" } }) },
    ]);
    const err = await wakeGet("/x").catch((e) => e);
    expect(err.code).toBe("BAD_INPUT");
    expect(err.message).toMatch(/Campo preenchido incorretamente/);
  });

  it("retries a 429 once when Retry-After is short", async () => {
    let n = 0;
    mockFetch([
      {
        method: "GET",
        path: "/loja",
        reply: () => (++n < 2 ? { status: 429, body: {}, headers: { "Retry-After": "0.001" } } : { ok: 1 }),
      },
    ]);
    await expect(wakeGet("/loja")).resolves.toEqual({ ok: 1 });
    expect(n).toBe(2);
  });

  it("does not hammer a rate limit: one retry at most, none when the wait is long", async () => {
    let n = 0;
    mockFetch([
      { method: "GET", path: "/loja", reply: () => (++n, { status: 429, body: {}, headers: { "Retry-After": "0.001" } }) },
      { method: "GET", path: "/long", reply: () => (++n, { status: 429, body: {}, headers: { "Retry-After": "60" } }) },
    ]);
    const err = await wakeGet("/loja").catch((e) => e);
    expect(err.code).toBe("RATE_LIMITED");
    expect(err.message).toMatch(/blocked for an hour|block the token/);
    expect(n).toBe(2);
    n = 0;
    expect((await wakeGet("/long").catch((e) => e)).code).toBe("RATE_LIMITED");
    expect(n).toBe(1);
  });

  it("retries a 5xx and then succeeds", async () => {
    let n = 0;
    mockFetch([{ method: "GET", path: "/loja", reply: () => (++n < 2 ? { status: 503, body: {} } : { ok: 1 }) }]);
    await expect(wakeGet("/loja")).resolves.toEqual({ ok: 1 });
    expect(n).toBe(2);
  });

  it("reports PROVIDER_DOWN when the network keeps failing", async () => {
    let n = 0;
    global.fetch = async () => {
      n += 1;
      throw new Error("socket hang up");
    };
    const err = await wakeGet("/loja").catch((e) => e);
    expect(err.code).toBe("PROVIDER_DOWN");
    expect(n).toBe(3);
  });

  it("refuses to run without a token", async () => {
    const saved = process.env.WAKE_API_TOKEN;
    delete process.env.WAKE_API_TOKEN;
    try {
      expect((await wakeGet("/loja").catch((e) => e)).code).toBe("INTERNAL");
    } finally {
      process.env.WAKE_API_TOKEN = saved;
    }
  });
});
