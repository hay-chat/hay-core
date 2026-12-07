import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { BASE } = require("./fixtures");
const { createFakeServer, mockFetch } = require("./harness");
const { registerProductTools, skuPrice } = require("../tools/products");

let server;
beforeEach(() => {
  server = createFakeServer();
  registerProductTools(server);
});

function product(overrides = {}) {
  return {
    id: 5555,
    name: "Camiseta Azul",
    url: "https://loja.test/camiseta-azul",
    active: true,
    skus: {
      data: [
        {
          id: 7777,
          sku: "CAM-AZ-M",
          title: "Camiseta Azul M",
          price_sale: 99.9,
          price_discount: 79.9,
          quantity_managed: true,
          total_in_stock: 4,
          blocked_sale: false,
        },
        {
          id: 7778,
          sku: "CAM-AZ-G",
          title: "Camiseta Azul G",
          price_sale: 99.9,
          price_discount: 0,
          quantity_managed: true,
          total_in_stock: 0,
          blocked_sale: false,
        },
      ],
    },
    ...overrides,
  };
}

const stocks = [
  {
    id: 7777,
    sku: "CAM-AZ-M",
    name: "Camiseta Azul - M",
    quantity_managed: true,
    total_in_stock: 4,
    total_delivery_time: 2,
    blocked_sale: false,
  },
  {
    id: 7778,
    sku: "CAM-AZ-G",
    name: "Camiseta Azul - G",
    quantity_managed: true,
    total_in_stock: 0,
    total_delivery_time: 2,
    blocked_sale: false,
  },
];

describe("yampi_search_products", () => {
  it("searches active products and prices each variant", async () => {
    const { calls } = mockFetch([
      {
        method: "GET",
        path: `${BASE}/catalog/products`,
        reply: () => ({ data: [product()], meta: { pagination: { total: 1 } } }),
      },
    ]);
    const { data } = await server.call("yampi_search_products", { query: "camiseta azul" });
    expect(calls[0].query.get("q")).toBe("camiseta azul");
    expect(calls[0].query.get("active")).toBe("1");
    expect(calls[0].query.get("include")).toBe("skus");
    expect(data.products[0].skus[0]).toMatchObject({
      price: { amount: "79.90" },
      listPrice: { amount: "99.90" },
      inStock: true,
      stock: 4,
    });
    expect(data.products[0].skus[1]).toMatchObject({
      price: { amount: "99.90" },
      listPrice: null,
      inStock: false,
    });
  });

  it("says when nothing matches", async () => {
    mockFetch([{ method: "GET", path: `${BASE}/catalog/products`, reply: () => ({ data: [] }) }]);
    const { data } = await server.call("yampi_search_products", { query: "xyz" });
    expect(data.message).toMatch(/No product/);
  });

  it("uses the promotional price only when above zero", () => {
    expect(skuPrice({ price_sale: 50, price_discount: 0 })).toBe(50);
    expect(skuPrice({ price_sale: 50, price_discount: 40 })).toBe(40);
  });
});

describe("yampi_check_stock", () => {
  it("resolves a SKU code and narrows to that variant", async () => {
    mockFetch([
      { method: "GET", path: `${BASE}/catalog/products`, reply: () => ({ data: [product()] }) },
      {
        method: "GET",
        path: `${BASE}/catalog/products/5555/stocks`,
        reply: () => ({ data: stocks }),
      },
    ]);
    const { data } = await server.call("yampi_check_stock", { sku: "cam-az-g" });
    expect(data.variants).toEqual([
      expect.objectContaining({ sku: "CAM-AZ-G", available: 0, inStock: false, shipsInDays: 2 }),
    ]);
  });

  it("returns candidates when a name is ambiguous", async () => {
    mockFetch([
      {
        method: "GET",
        path: `${BASE}/catalog/products`,
        reply: () => ({ data: [product(), product({ id: 6, name: "Camiseta Azul Infantil" })] }),
      },
    ]);
    const res = await server.call("yampi_check_stock", { product_name: "camiseta" });
    expect(res.error.code).toBe("BAD_INPUT");
    expect(res.error.details.matches).toHaveLength(2);
  });

  it("picks the exact name among partial matches", async () => {
    mockFetch([
      {
        method: "GET",
        path: `${BASE}/catalog/products`,
        reply: () => ({ data: [product(), product({ id: 6, name: "Camiseta Azul Infantil" })] }),
      },
      {
        method: "GET",
        path: `${BASE}/catalog/products/5555/stocks`,
        reply: () => ({ data: stocks }),
      },
    ]);
    const { data } = await server.call("yampi_check_stock", { product_name: "camiseta azul" });
    expect(data.variants).toHaveLength(2);
  });

  it("reports an unknown SKU as NOT_FOUND", async () => {
    mockFetch([
      { method: "GET", path: `${BASE}/catalog/products`, reply: () => ({ data: [product()] }) },
    ]);
    const res = await server.call("yampi_check_stock", { sku: "NOPE" });
    expect(res.error.code).toBe("NOT_FOUND");
  });

  it("reports an unknown product id as NOT_FOUND", async () => {
    mockFetch([
      {
        method: "GET",
        path: `${BASE}/catalog/products/1/stocks`,
        reply: () => ({ status: 404, body: {} }),
      },
    ]);
    const res = await server.call("yampi_check_stock", { product_id: "1" });
    expect(res.error.code).toBe("NOT_FOUND");
  });

  it("needs something to look up", async () => {
    const res = await server.call("yampi_check_stock", {});
    expect(res.error.code).toBe("BAD_INPUT");
  });
});
