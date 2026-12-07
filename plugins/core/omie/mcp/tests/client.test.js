import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { mockFetch, fault, noRecords, resetOmie } = require("./harness");
const { omieCall, omieCallOrNull, MAX_FAILURES_PER_WINDOW } = require("../lib/client");

beforeEach(() => resetOmie());
afterEach(() => vi.useRealTimers());

const rejection = async (promise) => {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  throw new Error("expected a rejection");
};

describe("omieCall", () => {
  it("posts call, keys and param to the service URL and decodes Omie's entities", async () => {
    const { calls } = mockFetch([
      {
        service: "geral/clientes",
        call: "ListarClientes",
        reply: () => ({ clientes_cadastro: [{ razao_social: "ALFA &amp; BETA &#124; LTDA" }] }),
      },
    ]);
    const res = await omieCall("geral/clientes", "ListarClientes", { pagina: 1 });
    expect(res.clientes_cadastro[0].razao_social).toBe("ALFA & BETA | LTDA");
    expect(calls[0].url.href).toBe("https://app.omie.com.br/api/v1/geral/clientes/");
    expect(calls[0].init.method).toBe("POST");
    expect(calls[0].body).toEqual({
      call: "ListarClientes",
      app_key: "key",
      app_secret: "secret",
      param: [{ pagina: 1 }],
    });
  });

  it("answers a repeated question from the cache instead of asking Omie again", async () => {
    const { calls } = mockFetch([
      { service: "geral/clientes", call: "ConsultarCliente", reply: () => ({ razao_social: "A" }) },
    ]);
    await omieCall("geral/clientes", "ConsultarCliente", { codigo_cliente_omie: 1 });
    const again = await omieCall("geral/clientes", "ConsultarCliente", { codigo_cliente_omie: 1 });
    expect(again.razao_social).toBe("A");
    expect(calls).toHaveLength(1);
  });

  it("treats Omie's 'no records' fault as not found, and caches it too", async () => {
    const { calls } = mockFetch([]);
    expect(await omieCallOrNull("produtos/pedido", "ListarPedidos", { pagina: 1 })).toBeNull();
    const err = await rejection(omieCall("produtos/pedido", "ListarPedidos", { pagina: 1 }));
    expect(err.code).toBe("NOT_FOUND");
    expect(calls).toHaveLength(1);
  });

  it("serves a recent answer when Omie refuses a redundant request", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-07T12:00:00Z"));
    let n = 0;
    mockFetch([
      {
        service: "geral/clientes",
        call: "ConsultarCliente",
        reply: () =>
          ++n === 1
            ? { razao_social: "Primeira" }
            : { status: 500, body: fault("Consumo redundante detectado. Aguarde 60 segundos.") },
      },
    ]);
    await omieCall("geral/clientes", "ConsultarCliente", { codigo_cliente_omie: 1 });
    vi.setSystemTime(new Date("2026-12-07T12:02:00Z"));
    const res = await omieCall("geral/clientes", "ConsultarCliente", { codigo_cliente_omie: 1 });
    expect(res.razao_social).toBe("Primeira");
    expect(n).toBe(2);
  });

  it("says to wait when a redundant request has nothing cached", async () => {
    mockFetch([
      {
        service: "geral/clientes",
        call: "ConsultarCliente",
        reply: () => ({ status: 500, body: fault("Esta requisição já foi realizada.") }),
      },
    ]);
    const err = await rejection(omieCall("geral/clientes", "ConsultarCliente", { codigo_cliente_omie: 2 }));
    expect(err.code).toBe("RATE_LIMITED");
    expect(err.message).toMatch(/once a minute/);
  });

  it("maps wrong keys and a missing API add-on to actionable errors", async () => {
    mockFetch([
      {
        service: "geral/clientes",
        call: "ListarClientes",
        reply: () => ({ status: 500, body: fault("A chave de acesso não é válida.", "SOAP-ENV:Client-101") }),
      },
      { service: "geral/produtos", call: "ListarProdutosResumido", reply: () => ({ status: 406, body: null }) },
      { service: "estoque/consulta", call: "ListarPosEstoque", reply: () => ({ status: 204, body: null }) },
    ]);
    expect((await rejection(omieCall("geral/clientes", "ListarClientes", {}))).code).toBe("AUTH_FAILED");
    expect((await rejection(omieCall("geral/produtos", "ListarProdutosResumido", {}))).code).toBe(
      "SCOPE_MISSING",
    );
    expect((await rejection(omieCall("estoque/consulta", "ListarPosEstoque", {}))).message).toMatch(
      /not active/,
    );
  });

  it("stops calling a method Omie blocked with 425", async () => {
    const { calls } = mockFetch([
      { service: "produtos/pedido", call: "ListarPedidos", reply: () => ({ status: 425, body: fault("Bloqueado") }) },
    ]);
    const err = await rejection(omieCall("produtos/pedido", "ListarPedidos", { pagina: 1 }));
    expect(err.code).toBe("RATE_LIMITED");
    expect(err.message).toMatch(/30 minutes/);
    const next = await rejection(omieCall("produtos/pedido", "ListarPedidos", { pagina: 2 }));
    expect(next.code).toBe("RATE_LIMITED");
    expect(calls).toHaveLength(1);
  });

  it(`pauses a method locally after ${MAX_FAILURES_PER_WINDOW} errors, before Omie's 10`, async () => {
    const { calls } = mockFetch([
      {
        service: "produtos/pedido",
        call: "ConsultarPedido",
        reply: () => ({ status: 500, body: fault("Tag [codigo_pedido] inválida") }),
      },
    ]);
    for (let i = 0; i < MAX_FAILURES_PER_WINDOW; i++) {
      const err = await rejection(omieCall("produtos/pedido", "ConsultarPedido", { codigo_pedido: i }));
      expect(err.code).toBe("PROVIDER_REFUSED");
    }
    const paused = await rejection(omieCall("produtos/pedido", "ConsultarPedido", { codigo_pedido: 99 }));
    expect(paused.code).toBe("RATE_LIMITED");
    expect(calls).toHaveLength(MAX_FAILURES_PER_WINDOW);
  });

  it("retries a 429 once, honouring Retry-After", async () => {
    vi.useFakeTimers();
    let n = 0;
    const { calls } = mockFetch([
      {
        service: "geral/produtos",
        call: "ListarProdutosResumido",
        reply: () =>
          ++n === 1 ? { status: 429, body: null, headers: { "retry-after": "1" } } : { ok: true },
      },
    ]);
    const pending = omieCall("geral/produtos", "ListarProdutosResumido", {});
    await vi.runAllTimersAsync();
    expect(await pending).toEqual({ ok: true });
    expect(calls).toHaveLength(2);
  });

  it("gives up after a second 5xx without an Omie fault", async () => {
    vi.useFakeTimers();
    const { calls } = mockFetch([
      { service: "geral/produtos", call: "ListarProdutosResumido", reply: () => ({ status: 502, body: null }) },
    ]);
    const pending = rejection(omieCall("geral/produtos", "ListarProdutosResumido", {}));
    await vi.runAllTimersAsync();
    expect((await pending).code).toBe("PROVIDER_DOWN");
    expect(calls).toHaveLength(2);
  });

  it("requires the keys", async () => {
    delete process.env.OMIE_APP_SECRET;
    mockFetch([]);
    expect((await rejection(omieCall("geral/clientes", "ListarClientes", {}))).code).toBe("INTERNAL");
  });
});
