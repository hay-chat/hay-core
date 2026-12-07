import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch } = require("./harness");
const { registerProductTools } = require("../tools/products");
const { product, stock, list } = require("./fixtures");

let server;
beforeEach(() => {
  process.env.OLIST_ERP_ACCESS_TOKEN = "tok";
  server = createFakeServer();
  registerProductTools(server);
});

const error = (res) => JSON.parse(res.text);
const requests = (calls) =>
  calls.map((c) => `${c.method} ${c.path}${c.query.size ? `?${c.query}` : ""}`);

describe("olisterp_search_products", () => {
  it("searches by SKU, then by name, and returns price and available stock", async () => {
    const { calls } = mockFetch([
      {
        path: "/public-api/v3/produtos",
        reply: ({ query }) => (query.get("nome") ? list([product()]) : list([])),
      },
      { path: "/public-api/v3/estoque/301", reply: () => stock() },
    ]);
    const res = await server.call("olisterp_search_products", { query: "camiseta azul" });
    expect(requests(calls)).toEqual([
      "GET /public-api/v3/produtos?codigo=camiseta+azul&situacao=A&limit=10",
      "GET /public-api/v3/produtos?nome=camiseta+azul&situacao=A&limit=20",
      "GET /public-api/v3/estoque/301",
    ]);
    expect(res.data.products).toEqual([
      {
        product_id: 301,
        sku: "CAM-AZ-M",
        name: "Camiseta azul M",
        gtin: "7891234567895",
        unit: "UN",
        category: "Roupas >> Camisetas",
        priceBRL: 99.9,
        promotionalPriceBRL: 94.95,
        stock: { available: 10, inStock: true, reserved: 2 },
      },
    ]);
    // Cost prices are the merchant's.
    expect(res.text).not.toMatch(/precoCusto|40/);
    expect(res.data.summary).toBe(
      "Camiseta azul M (CAM-AZ-M): R$ 99.90, on sale R$ 94.95, 10 available",
    );
  });

  it("looks a barcode up by GTIN first", async () => {
    const { calls } = mockFetch([
      { path: "/public-api/v3/produtos", reply: () => list([product()]) },
      { path: "/public-api/v3/estoque/301", reply: () => stock({ disponivel: 0 }) },
    ]);
    const res = await server.call("olisterp_search_products", { query: "7891234567895" });
    expect(requests(calls)[0]).toBe(
      "GET /public-api/v3/produtos?gtin=7891234567895&situacao=A&limit=10",
    );
    expect(res.data.products[0].stock).toEqual({ available: 0, inStock: false, reserved: 2 });
    expect(res.data.summary).toMatch(/out of stock$/);
  });

  it("caps the list at five and says how many more matched", async () => {
    const many = Array.from({ length: 7 }, (_, i) => product({ id: 400 + i, sku: `S${i}` }));
    mockFetch([
      {
        path: "/public-api/v3/produtos",
        reply: ({ query }) => (query.get("nome") ? list(many) : list([])),
      },
      { path: /^\/public-api\/v3\/estoque\/\d+$/, reply: () => stock() },
    ]);
    const res = await server.call("olisterp_search_products", { query: "camiseta" });
    expect(res.data.products).toHaveLength(5);
    expect(res.data.more).toBe(2);
  });

  it("answers NOT_FOUND with what to ask next", async () => {
    mockFetch([{ path: "/public-api/v3/produtos", reply: () => ({ status: 404, body: null }) }]);
    const res = await server.call("olisterp_search_products", { query: "unicórnio" });
    expect(error(res).code).toBe("NOT_FOUND");
    expect(error(res).message).toMatch(/SKU/);
  });

  it("says the app needs the stock permission when Olist refuses it", async () => {
    mockFetch([
      { path: "/public-api/v3/produtos", reply: () => list([product()]) },
      { path: "/public-api/v3/estoque/301", reply: () => ({ status: 403, body: null }) },
    ]);
    const res = await server.call("olisterp_search_products", { query: "CAM-AZ-M" });
    expect(error(res).code).toBe("SCOPE_MISSING");
  });

  it("refuses a one-letter search", async () => {
    const { calls } = mockFetch([]);
    const res = await server.call("olisterp_search_products", { query: " a " });
    expect(error(res).code).toBe("BAD_INPUT");
    expect(calls).toHaveLength(0);
  });
});
