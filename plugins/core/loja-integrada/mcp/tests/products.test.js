import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
require("./fixtures");
const { createFakeServer, mockFetch } = require("./harness");
const { registerProductTools, availability } = require("../tools/products");

function server() {
  const s = createFakeServer();
  registerProductTools(s);
  return s;
}

const PARENT = {
  id: 198399254,
  nome: "Mochila Cinza",
  sku: "MOCH-1",
  tipo: "atributo",
  ativo: true,
  removido: false,
  url: "https://loja.example/mochila-cinza",
  descricao_completa: "<p>Mochila <strong>juvenil</strong></p>",
  filhos: ["/api/v1/produto/198399269"],
  preco_cheio: 100,
  preco_promocional: 80,
  estoque_gerenciado: true,
  estoque_quantidade: 0,
  estoque_situacao_em_estoque: 0,
  estoque_situacao_sem_estoque: -1,
};

const CHILD = {
  id: 198399269,
  nome: null,
  sku: "MOCH-1-azul",
  tipo: "atributo_opcao",
  ativo: true,
  removido: false,
  pai: "/api/v1/produto/198399254",
  preco_cheio: 100,
  preco_promocional: null,
  estoque_gerenciado: true,
  estoque_quantidade: 4,
  estoque_situacao_em_estoque: 2,
  estoque_situacao_sem_estoque: -1,
};

const SIMPLE = {
  id: 238281213,
  nome: "Adaptador Headset Xbox",
  sku: "16167",
  tipo: "normal",
  ativo: true,
  removido: false,
  preco_cheio: 100,
  estoque_gerenciado: false,
  estoque_situacao_em_estoque: 3,
};

function catalogRoutes() {
  return [
    {
      method: "GET",
      path: "/v1/produto",
      reply: ({ query }) => {
        if (query.get("sku")) {
          const hit = [PARENT, CHILD, SIMPLE].filter((p) => p.sku === query.get("sku"));
          return { meta: { total_count: hit.length }, objects: hit };
        }
        return { meta: { total_count: 3, offset: 0 }, objects: [PARENT, CHILD, SIMPLE] };
      },
    },
    { method: "GET", path: `/v1/produto/${PARENT.id}`, reply: () => PARENT },
    { method: "GET", path: `/v1/produto/${CHILD.id}`, reply: () => CHILD },
    { method: "GET", path: `/v1/produto/${SIMPLE.id}`, reply: () => SIMPLE },
  ];
}

describe("loja_integrada_search_products", () => {
  it("matches names without accents or case and returns price and stock", async () => {
    const { calls } = mockFetch(catalogRoutes());
    const res = await server().call("loja_integrada_search_products", { query: "MOCHILA cinza" });
    expect(res.isError).toBe(false);
    expect(res.data.count).toBe(1);
    expect(res.data.products[0]).toMatchObject({
      name: "Mochila Cinza",
      price: { regular: "100.00", promotional: "80.00", current: "80.00", currency: "BRL" },
      stock: { managed: true, quantity: 0, available: false },
    });
    expect(calls[0].query.get("ativo")).toBe("true");
  });

  it("finds by exact SKU", async () => {
    mockFetch(catalogRoutes());
    const res = await server().call("loja_integrada_search_products", { sku: "16167" });
    expect(res.data.products[0]).toMatchObject({ name: "Adaptador Headset Xbox", stock: { available: true, shipsInDays: 3 } });
  });

  it("returns NOT_FOUND with guidance", async () => {
    mockFetch(catalogRoutes());
    const res = await server().call("loja_integrada_search_products", { query: "bicicleta" });
    expect(res.error.code).toBe("NOT_FOUND");
    expect(res.error.message).toMatch(/SKU|link/);
  });

  it("needs a query or a SKU", async () => {
    mockFetch([]);
    const res = await server().call("loja_integrada_search_products", {});
    expect(res.error.code).toBe("BAD_INPUT");
  });

  it("surfaces an auth failure", async () => {
    mockFetch([{ method: "GET", path: "/v1/produto", reply: () => ({ status: 403, body: {} }) }]);
    const res = await server().call("loja_integrada_search_products", { query: "mochila" });
    expect(res.error.code).toBe("SCOPE_MISSING");
  });
});

describe("loja_integrada_get_product", () => {
  it("shows a variant's parent with every variant's stock", async () => {
    mockFetch(catalogRoutes());
    const res = await server().call("loja_integrada_get_product", { sku: "MOCH-1-azul" });
    expect(res.data).toMatchObject({ id: PARENT.id, selectedVariant: "MOCH-1-azul", description: "Mochila juvenil" });
    expect(res.data.variants).toEqual([
      expect.objectContaining({ sku: "MOCH-1-azul", stock: { managed: true, quantity: 4, available: true, shipsInDays: 2 } }),
    ]);
  });

  it("returns NOT_FOUND for an unknown id", async () => {
    mockFetch([{ method: "GET", path: "/v1/produto/1", reply: () => ({ status: 404, body: {} }) }]);
    const res = await server().call("loja_integrada_get_product", { product_id: "1" });
    expect(res.error.code).toBe("NOT_FOUND");
  });
});

describe("availability", () => {
  it("ships in N days at zero stock when the store allows it", () => {
    expect(
      availability({ estoque_gerenciado: true, estoque_quantidade: 0, estoque_situacao_sem_estoque: 10 }),
    ).toEqual({ managed: true, quantity: 0, available: true, shipsInDays: 10 });
  });
});
