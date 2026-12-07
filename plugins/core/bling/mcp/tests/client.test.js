import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { blingApi, blingGetOrNull, BlingApiError } = require("../lib/client");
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
  process.env.BLING_ACCESS_TOKEN = "tok";
  process.env.BLING_MIN_INTERVAL_MS = "0";
});

describe("blingApi", () => {
  it("sends the bearer token, the enable-jwt header and array filters", async () => {
    let seen;
    global.fetch = async (url, init) => {
      seen = { url: String(url), init };
      return response(200, { data: [] });
    };
    expect(
      await blingApi("GET", "/pedidos/vendas", { query: { "numerosLojas[]": ["A1", "B2"], numero: "", limite: 5 } }),
    ).toEqual({ data: [] });
    expect(seen.url).toBe(
      "https://api.bling.com.br/Api/v3/pedidos/vendas?numerosLojas%5B%5D=A1&numerosLojas%5B%5D=B2&limite=5",
    );
    expect(seen.init.headers).toEqual({
      Authorization: "Bearer tok",
      Accept: "application/json",
      "enable-jwt": "1",
    });
  });

  it("sends a JSON body on writes", async () => {
    let seen;
    global.fetch = async (url, init) => {
      seen = init;
      return response(200, "");
    };
    expect(await blingApi("PATCH", "/contatos/1", { body: { celular: "1" } })).toBeNull();
    expect(seen.method).toBe("PATCH");
    expect(seen.headers["Content-Type"]).toBe("application/json");
    expect(JSON.parse(seen.body)).toEqual({ celular: "1" });
  });

  it("refuses to call without a token", async () => {
    let called = false;
    global.fetch = async () => {
      called = true;
      return response(200, {});
    };
    delete process.env.BLING_ACCESS_TOKEN;
    const err = await failure(blingApi("GET", "/produtos"));
    expect(err.code).toBe("INTERNAL");
    expect(called).toBe(false);
  });

  it("spaces requests to stay under Bling's 3 per second", async () => {
    process.env.BLING_MIN_INTERVAL_MS = "60";
    const starts = [];
    global.fetch = async () => {
      starts.push(Date.now());
      return response(200, {});
    };
    await Promise.all([blingApi("GET", "/a"), blingApi("GET", "/b"), blingApi("GET", "/c")]);
    expect(starts[1] - starts[0]).toBeGreaterThanOrEqual(45);
    expect(starts[2] - starts[1]).toBeGreaterThanOrEqual(45);
  });

  it("retries a 429 after Retry-After, for writes too, then reports RATE_LIMITED", async () => {
    let n = 0;
    global.fetch = async () => {
      n += 1;
      return response(429, { error: { type: "TOO_MANY_REQUESTS" } }, { "retry-after": "0.01" });
    };
    const err = await failure(blingApi("PATCH", "/contatos/1", { body: {} }));
    expect(n).toBe(4);
    expect(err).toBeInstanceOf(BlingApiError);
    expect(err).toMatchObject({ code: "RATE_LIMITED", retryable: true, status: 429 });
  });

  it("retries a GET that timed out but never a write", async () => {
    let n = 0;
    global.fetch = async () => {
      n += 1;
      if (n === 1) throw new Error("The operation was aborted due to timeout");
      return response(200, { data: { id: 1 } });
    };
    expect(await blingApi("GET", "/produtos/1")).toEqual({ data: { id: 1 } });
    expect(n).toBe(2);

    n = 0;
    global.fetch = async () => {
      n += 1;
      throw new Error("socket hang up");
    };
    const err = await failure(blingApi("PATCH", "/pedidos/vendas/1", { body: {} }));
    expect(err.code).toBe("OUTCOME_UNKNOWN");
    expect(n).toBe(1);
  });

  it("maps 401 and 403 to reconnect instructions without retrying", async () => {
    let n = 0;
    global.fetch = async () => {
      n += 1;
      return response(401, { error: { type: "UNAUTHORIZED", message: "invalid_token" } });
    };
    const unauthorized = await failure(blingApi("GET", "/pedidos/vendas"));
    expect(unauthorized).toMatchObject({ code: "AUTH_FAILED", retryable: false, status: 401 });
    expect(n).toBe(1);

    global.fetch = async () => response(403, { error: { type: "FORBIDDEN" } });
    const forbidden = await failure(blingApi("GET", "/nfe"));
    expect(forbidden.code).toBe("SCOPE_MISSING");
    expect(forbidden.message).toMatch(/approve the app again/);
  });

  it("does not pass an HTML error page on to the agent", async () => {
    global.fetch = async () => response(400, "<!DOCTYPE html><html>...</html>");
    const err = await failure(blingApi("GET", "/nope"));
    expect(err.message).toBe("Bling answered HTTP 400.");
  });

  it("answers null for a 404 when asked", async () => {
    global.fetch = async () => response(404, { error: { type: "RESOURCE_NOT_FOUND", message: "Recurso não encontrado" } });
    expect(await blingGetOrNull("/contatos/1")).toBeNull();
    const err = await failure(blingApi("GET", "/contatos/1"));
    expect(err).toMatchObject({ code: "NOT_FOUND", notFound: true });
    expect(err.message).toBe("Bling refused: Recurso não encontrado");
  });
});
