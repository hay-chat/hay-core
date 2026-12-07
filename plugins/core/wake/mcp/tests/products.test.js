import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { variant } = require("./fixtures");
const { createFakeServer, mockFetch } = require("./harness");
const { registerProductTools, stockOf } = require("../tools/products");

function server() {
  const s = createFakeServer();
  registerProductTools(s);
  return s;
}

function page(rows, { next = true, last } = {}) {
  return {
    status: 200,
    body: rows,
    headers: {
      "X-Total-Count": "120",
      "X-Tem-Proxima-Pagina": next ? "true" : "false",
      "X-Ultimo-Produto-Variante-Id": String(last ?? rows[rows.length - 1]?.produtoVarianteId ?? ""),
    },
  };
}

describe("wake_search_products", () => {
  it("finds a SKU with price, list price and stock across distribution centres", async () => {
    const { calls } = mockFetch([{ method: "GET", path: "/produtos/724683", reply: () => variant() }]);
    const res = await server().call("wake_search_products", { sku: " 724683 " });
    expect(res.isError).toBe(false);
    expect(res.data.products[0]).toMatchObject({
      productId: 29,
      name: "Tênis Corrida Azul",
      brand: "Passo Leve",
      available: true,
    });
    expect(res.data.products[0].variants[0]).toMatchObject({
      sku: "724683",
      price: { currency: "BRL", price: "159.90", listPrice: "199.90" },
      stock: { quantity: 6, available: true, preOrder: false },
    });
    expect(res.text).not.toMatch(/precoCusto|"60/);
    expect(calls[0].query.get("tipoIdentificador")).toBe("Sku");
    expect(calls[0].query.get("camposAdicionais")).toBe("Estoque");
  });

  it("returns NOT_FOUND for an unknown SKU", async () => {
    mockFetch([{ method: "GET", path: "/produtos/nope", reply: () => ({ status: 404, body: "Nenhum produto encontrado" }) }]);
    const res = await server().call("wake_search_products", { sku: "nope" });
    expect(res.error.code).toBe("NOT_FOUND");
  });

  it("scans the catalog by name with the cursor, groups variants and skips hidden items", async () => {
    const first = Array.from({ length: 50 }, (_, i) =>
      variant({ produtoVarianteId: 1000 + i, produtoId: 500 + i, nome: `Meia ${i}`, nomeProdutoPai: `Meia ${i}`, sku: `M${i}` }),
    );
    first[3] = variant({ produtoVarianteId: 1003, produtoId: 29, nome: "Tênis Corrida Azul 38", sku: "T38" });
    first[4] = variant({ produtoVarianteId: 1004, produtoId: 29, nome: "Tênis Corrida Azul 39", sku: "T39", estoque: [] });
    first[5] = variant({ produtoVarianteId: 1005, produtoId: 31, nome: "Tenis corrida oculto", exibirSite: false });
    const second = [variant({ produtoVarianteId: 2000, produtoId: 40, nome: "Tênis Corrida Verde", nomeProdutoPai: "Tênis Corrida Verde", sku: "V1" })];
    const { calls } = mockFetch([
      { method: "GET", path: "/produtos", reply: (ctx) => (ctx.query.get("produtoVarianteIdDe") ? page(second, { next: false }) : page(first)) },
    ]);
    const res = await server().call("wake_search_products", { query: "tenis  CORRIDA" });
    expect(res.isError).toBe(false);
    expect(res.data.products.map((p) => p.productId)).toEqual([29, 40]);
    expect(res.data.products[0].variants.map((v) => v.sku)).toEqual(["T38", "T39"]);
    expect(res.data.products[0].variants[1].stock).toMatchObject({ quantity: 0, available: false });
    expect(res.data.note).toBeNull();
    expect(calls[0].query.get("somenteValidos")).toBe("true");
    expect(calls[1].query.get("produtoVarianteIdDe")).toBe("1049");
  });

  it("says when the catalog was only partly searched", async () => {
    let n = 0;
    mockFetch([
      {
        method: "GET",
        path: "/produtos",
        reply: () => {
          n += 1;
          return page(Array.from({ length: 50 }, (_, i) => variant({ produtoVarianteId: n * 100 + i, nome: "Meia" })));
        },
      },
    ]);
    const res = await server().call("wake_search_products", { query: "chinelo" });
    expect(res.error.code).toBe("NOT_FOUND");
    expect(res.error.message).toMatch(/first 200 catalog items.*no name search/);
    expect(n).toBe(4);
  });

  it("asks for a name or SKU", async () => {
    mockFetch([]);
    const res = await server().call("wake_search_products", {});
    expect(res.error.code).toBe("BAD_INPUT");
  });

  it("maps 401 and 429 on the catalog", async () => {
    mockFetch([{ method: "GET", path: "/produtos/1", reply: () => ({ status: 401, body: {} }) }]);
    expect((await server().call("wake_search_products", { sku: "1" })).error.code).toBe("AUTH_FAILED");
    mockFetch([{ method: "GET", path: "/produtos", reply: () => ({ status: 429, body: {}, headers: { "Retry-After": "30" } }) }]);
    expect((await server().call("wake_search_products", { query: "x" })).error.code).toBe("RATE_LIMITED");
  });
});

describe("stockOf", () => {
  it("counts pre-order stock as available and unknown stock as unknown", () => {
    expect(stockOf({ estoque: [{ estoqueFisico: 0, estoqueReservado: 0, permitePreVenda: true, estoquePreVenda: 3 }] })).toMatchObject({
      available: true,
      preOrder: true,
    });
    expect(stockOf({})).toEqual({ quantity: null, available: null, preOrder: false });
  });
});
