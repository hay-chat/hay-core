import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { olistApi, olistGetOrNull, OlistApiError } = require("../lib/client");

function reply(status, body, headers = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => headers[name.toLowerCase()] ?? null },
    text: async () =>
      body === undefined || body === null
        ? ""
        : typeof body === "string"
          ? body
          : JSON.stringify(body),
  };
}

async function failure(promise) {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  throw new Error("expected the call to fail");
}

beforeEach(() => {
  process.env.OLIST_ERP_ACCESS_TOKEN = "tok";
});

describe("olistApi", () => {
  it("calls the v3 base URL with the bearer token and skips empty query values", async () => {
    let seen;
    global.fetch = async (url, init) => {
      seen = { url: String(url), init };
      return reply(200, { itens: [] });
    };
    await olistApi("GET", "/pedidos", { query: { numero: 1042, cpfCnpj: "", x: undefined } });
    expect(seen.url).toBe("https://api.tiny.com.br/public-api/v3/pedidos?numero=1042");
    expect(seen.init.method).toBe("GET");
    expect(seen.init.headers).toEqual({ Authorization: "Bearer tok", Accept: "application/json" });
    expect(seen.init.body).toBeUndefined();
  });

  it("sends a JSON body on writes and reads 204 as null", async () => {
    let seen;
    global.fetch = async (url, init) => {
      seen = init;
      return reply(204, null);
    };
    expect(await olistApi("PUT", "/pedidos/1", { body: { observacoes: "x" } })).toBeNull();
    expect(seen.headers["Content-Type"]).toBe("application/json");
    expect(JSON.parse(seen.body)).toEqual({ observacoes: "x" });
  });

  it("refuses to call without a token", async () => {
    let called = false;
    global.fetch = async () => {
      called = true;
      return reply(200, {});
    };
    delete process.env.OLIST_ERP_ACCESS_TOKEN;
    const err = await failure(olistApi("GET", "/info"));
    expect(err.code).toBe("INTERNAL");
    expect(called).toBe(false);
  });

  it("waits X-RateLimit-Reset on 429, retries, then reports RATE_LIMITED", async () => {
    let n = 0;
    global.fetch = async () => {
      n += 1;
      return reply(429, { mensagem: "Limite excedido" }, { "x-ratelimit-reset": "0.01" });
    };
    const err = await failure(olistApi("GET", "/pedidos"));
    expect(n).toBe(4);
    expect(err).toBeInstanceOf(OlistApiError);
    expect(err).toMatchObject({ code: "RATE_LIMITED", retryable: true, status: 429 });
  });

  it("retries a 429 on a write too (the request was refused, not run)", async () => {
    let n = 0;
    global.fetch = async () => {
      n += 1;
      return n === 1 ? reply(429, null, { "x-ratelimit-reset": "0.01" }) : reply(204, null);
    };
    expect(await olistApi("PUT", "/pedidos/1", { body: {} })).toBeNull();
    expect(n).toBe(2);
  });

  it("retries a GET after a 5xx or a network error", async () => {
    let n = 0;
    global.fetch = async () => {
      n += 1;
      if (n === 1) throw new Error("socket hang up");
      if (n === 2) return reply(503, "<html>down</html>");
      return reply(200, { ok: true });
    };
    expect(await olistApi("GET", "/info")).toEqual({ ok: true });
    expect(n).toBe(3);
  }, 10000);

  it("never replays a write after a 5xx or a network error: OUTCOME_UNKNOWN", async () => {
    let n = 0;
    global.fetch = async () => {
      n += 1;
      return reply(500, { mensagem: "Erro interno" });
    };
    const err = await failure(olistApi("PUT", "/contatos/1", { body: {} }));
    expect(n).toBe(1);
    expect(err.code).toBe("OUTCOME_UNKNOWN");

    n = 0;
    global.fetch = async () => {
      n += 1;
      throw new Error("timeout");
    };
    const lost = await failure(olistApi("POST", "/pedidos/1/marcadores", { body: [] }));
    expect(n).toBe(1);
    expect(lost.code).toBe("OUTCOME_UNKNOWN");
    expect(lost.message).toMatch(/check the record/);
  });

  it("maps 401 and 403 to reconnect instructions without retrying", async () => {
    let n = 0;
    global.fetch = async () => {
      n += 1;
      return reply(401, { mensagem: "Unauthorized" });
    };
    const unauthorized = await failure(olistApi("GET", "/pedidos"));
    expect(unauthorized).toMatchObject({ code: "AUTH_FAILED", retryable: false, status: 401 });
    expect(unauthorized.message).toMatch(/connect again/);
    expect(n).toBe(1);

    global.fetch = async () => reply(403, null);
    const forbidden = await failure(olistApi("GET", "/notas"));
    expect(forbidden.code).toBe("SCOPE_MISSING");
    expect(forbidden.message).toMatch(/Aplicativos/);
  });

  it("relays Olist's validation messages", async () => {
    global.fetch = async () =>
      reply(400, {
        mensagem: "Ocorreram erros de validação",
        detalhes: [{ campo: "email", mensagem: "E-mail inválido" }],
      });
    const err = await failure(olistApi("PUT", "/contatos/1", { body: {} }));
    expect(err.code).toBe("BAD_INPUT");
    expect(err.message).toBe(
      "Olist ERP refused: Ocorreram erros de validação — email: E-mail inválido",
    );
  });

  it("does not pass an HTML error page on to the agent", async () => {
    global.fetch = async () => reply(404, "<!DOCTYPE html><html>...</html>");
    const err = await failure(olistApi("GET", "/nope"));
    expect(err).toMatchObject({ code: "NOT_FOUND", notFound: true });
    expect(err.message).toBe("Olist ERP answered HTTP 404.");
  });
});

describe("olistGetOrNull", () => {
  it("answers null for a missing record and throws anything else", async () => {
    global.fetch = async () => reply(404, { mensagem: "Pedido não encontrado" });
    expect(await olistGetOrNull("/pedidos/1")).toBeNull();

    global.fetch = async () => reply(401, null);
    expect((await failure(olistGetOrNull("/pedidos/1"))).code).toBe("AUTH_FAILED");
  });
});
