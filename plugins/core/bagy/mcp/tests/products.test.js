import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { P, useEnv } = require("./fixtures");
const { createFakeServer, mockFetch } = require("./harness");
const { registerProductTools } = require("../tools/products");

let server;
beforeEach(() => {
  useEnv();
  server = createFakeServer();
  registerProductTools(server);
});

const product = {
  id: "18",
  cost_price: "70.00",
  name: "Tênis Azul",
  reference: "THR016",
  price: "139.00",
  promotional_price: "0.00",
  stock: "51",
  available: "1",
  available_in_store: "1",
  has_variation: "1",
  url: { https: "https://loja.test/tenis-azul" },
};
const hidden = { ...product, id: "19", name: "Tênis Azul (oculto)", available_in_store: "0" };

const variants = [
  {
    id: "3",
    product_id: "18",
    price: "139.00",
    stock: "4",
    available: "1",
    reference: "THR016-38",
    Sku: [
      { type: "Cor", value: "Azul" },
      { type: "Tamanho", value: "38" },
    ],
  },
  {
    id: "4",
    product_id: "18",
    price: "139.00",
    stock: "0",
    available: "0",
    reference: "THR016-40",
    Sku: [
      { type: "Cor", value: "Azul" },
      { type: "Tamanho", value: "40" },
    ],
  },
];

function routes() {
  return [
    {
      method: "GET",
      path: `${P}/products`,
      reply: (ctx) => {
        if (ctx.query.get("name")) {
          return { paging: { total: 2 }, Products: [{ Product: product }, { Product: hidden }] };
        }
        if (ctx.query.get("reference") === "THR016") {
          return { paging: { total: 1 }, Products: [{ Product: product }] };
        }
        return { status: 404, body: { code: 404, name: "No records found" } };
      },
    },
    {
      method: "GET",
      path: `${P}/products/variants`,
      reply: (ctx) =>
        ctx.query.get("product_id") === "18"
          ? { paging: { total: 2 }, Variants: variants.map((v) => ({ Variant: { ...v, cost_price: "70.00" } })) }
          : { status: 404, body: {} },
    },
  ];
}

describe("bagy_search_products", () => {
  it("merges name and reference matches and hides products not shown in the store", async () => {
    mockFetch(routes());
    const res = await server.call("bagy_search_products", { query: "THR016" });
    expect(res.data.found).toBe(1);
    expect(res.data.products[0]).toMatchObject({
      id: "18",
      name: "Tênis Azul",
      price: 139,
      stock: 51,
      hasVariants: true,
      currency: "BRL",
    });
  });

  it("says nothing matched instead of failing", async () => {
    mockFetch([
      { method: "GET", path: `${P}/products`, reply: () => ({ status: 404, body: { code: 404 } }) },
    ]);
    const res = await server.call("bagy_search_products", { query: "guarda-chuva" });
    expect(res.isError).toBe(false);
    expect(res.data.found).toBe(0);
  });

  it("maps a rejected token to AUTH_FAILED", async () => {
    mockFetch([
      { method: "GET", path: `${P}/products`, reply: () => ({ status: 401, body: { code: 401 } }) },
    ]);
    const res = await server.call("bagy_search_products", { query: "tenis" });
    expect(res.error.code).toBe("AUTH_FAILED");
  });
});

describe("bagy_search_products: variants", () => {
  it("returns each variant's options, price and stock, never cost prices", async () => {
    const { calls } = mockFetch(routes());
    const res = await server.call("bagy_search_products", { query: "tenis azul" });
    const [p] = res.data.products;
    expect(p.variants).toHaveLength(2);
    expect(p.variants[0]).toMatchObject({
      options: [
        { name: "Cor", value: "Azul" },
        { name: "Tamanho", value: "38" },
      ],
      price: 139,
      stock: 4,
      available: true,
    });
    expect(res.text).not.toMatch(/cost|70/);
    const variantCall = calls.find((c) => c.path === `${P}/products/variants`);
    expect(variantCall.query.get("product_id")).toBe("18");
  });

  it("narrows to the variant the customer asked about", async () => {
    mockFetch(routes());
    const res = await server.call("bagy_search_products", { query: "THR016", option: "azul 40" });
    const [p] = res.data.products;
    expect(p.optionMatched).toBe(true);
    expect(p.variants).toHaveLength(1);
    expect(p.variants[0]).toMatchObject({ stock: 0, available: false });
  });

  it("lists every variant when the option matches none", async () => {
    mockFetch(routes());
    const res = await server.call("bagy_search_products", { query: "THR016", option: "verde" });
    expect(res.data.products[0]).toMatchObject({ optionMatched: false });
    expect(res.data.products[0].variants).toHaveLength(2);
  });

  it("applies a running promotion only inside its dates", async () => {
    const running = {
      ...product,
      id: "20",
      has_variation: "0",
      promotional_price: "99.00",
      start_promotion: "2000-01-01",
      end_promotion: "2999-01-01",
    };
    const over = { ...running, id: "21", end_promotion: "2001-01-01" };
    mockFetch([
      {
        method: "GET",
        path: `${P}/products`,
        reply: () => ({ paging: { total: 2 }, Products: [{ Product: running }, { Product: over }] }),
      },
    ]);
    const res = await server.call("bagy_search_products", { query: "tenis azul" });
    expect(res.data.products.map((p) => p.promotionalPrice)).toEqual([99, null]);
    expect(res.data.products[0]).not.toHaveProperty("variants");
  });

  it("rejects an empty search without calling Bagy", async () => {
    const { calls } = mockFetch([]);
    const res = await server.call("bagy_search_products", { query: "  " });
    expect(res.error.code).toBe("BAD_INPUT");
    expect(calls).toHaveLength(0);
  });
});
