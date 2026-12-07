import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch } = require("./harness");
const { PRODUCT } = require("./fixtures");
const { registerProductTools } = require("../tools/products");

let server;
beforeEach(() => {
  process.env.BLING_ACCESS_TOKEN = "tok";
  process.env.BLING_MIN_INTERVAL_MS = "0";
  server = createFakeServer();
  registerProductTools(server);
});

const OUT_OF_STOCK = { ...PRODUCT, id: 4002, nome: "Camiseta azul G", codigo: "CAM-AZ-G", estoque: { saldoVirtualTotal: 0 } };

describe("bling_search_products", () => {
  it("searches active products by name when no SKU matches, without the cost price", async () => {
    const { calls } = mockFetch([
      {
        path: "/produtos",
        reply: ({ query }) => (query.get("nome") === "camiseta azul" ? { data: [PRODUCT, OUT_OF_STOCK] } : { data: [] }),
      },
    ]);
    const res = await server.call("bling_search_products", { query: "camiseta azul" });
    expect(res.data.products[0]).toEqual({
      product_id: 4001,
      name: "Camiseta azul M",
      sku: "CAM-AZ-M",
      price: 119.95,
      currency: "BRL",
      stock: 7,
      inStock: true,
      format: "simple",
      description: "Camiseta de algodão azul",
      imageUrl: "https://cdn.example.com/cam.jpg",
    });
    expect(res.data.products[1]).toMatchObject({ inStock: false, stock: 0 });
    expect(res.text).not.toContain("precoCusto");
    expect(res.data.summary).toContain("Camiseta azul G (SKU CAM-AZ-G):");
    expect(res.data.summary).toContain("out of stock");
    expect(calls.every((c) => c.query.get("criterio") === "2")).toBe(true);
  });

  it("tries the SKU first for a single word, then the barcode for digits", async () => {
    const { calls } = mockFetch([
      {
        path: "/produtos",
        reply: ({ query }) =>
          query.getAll("codigos[]").includes("CAM-AZ-M") || query.getAll("gtins[]").includes("7891234567895")
            ? { data: [PRODUCT] }
            : { data: [] },
      },
    ]);
    expect((await server.call("bling_search_products", { query: "CAM-AZ-M" })).data.products).toHaveLength(1);
    expect(calls).toHaveLength(1);
    expect((await server.call("bling_search_products", { query: "7891234567895" })).data.products).toHaveLength(1);
    expect(calls[1].query.getAll("gtins[]")).toEqual(["7891234567895"]);
  });

  it("filters to products in stock and says when nothing is left", async () => {
    mockFetch([{ path: "/produtos", reply: () => ({ data: [OUT_OF_STOCK] }) }]);
    const res = await server.call("bling_search_products", { query: "camiseta azul", in_stock_only: true });
    expect(res.data.code).toBe("NOT_FOUND");
    expect(res.data.message).toMatch(/with stock available/);
  });

  it("refuses an empty query", async () => {
    mockFetch([]);
    expect((await server.call("bling_search_products", { query: " " })).data.code).toBe("BAD_INPUT");
  });

  it("reports Bling being down as retryable after retrying the GET", async () => {
    let n = 0;
    mockFetch([{ path: "/produtos", reply: () => { n += 1; return { status: 503, body: "" }; } }]);
    const res = await server.call("bling_search_products", { query: "camiseta azul" });
    expect(res.data).toMatchObject({ code: "PROVIDER_DOWN", retryable: true });
    expect(n).toBe(4);
  }, 15000);
});
