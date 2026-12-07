import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { BASE } = require("./fixtures");
const { createFakeServer, mockFetch } = require("./harness");
const { registerProductTools } = require("../tools/products");
const { resetStoreCache } = require("../lib/store");

let server;
beforeEach(() => {
  server = createFakeServer();
  registerProductTools(server);
  resetStoreCache();
});

const STORE = { name: "Test Store", currency: "USD", secure_url: "https://shop.example/" };

const HOODIE = {
  id: 77,
  name: "Hoodie",
  sku: "HOOD",
  price: 70,
  sale_price: 60,
  calculated_price: 60,
  cost_price: 12,
  availability: "available",
  inventory_tracking: "variant",
  inventory_level: 0,
  custom_url: { url: "/hoodie/" },
  variants: [
    {
      id: 701,
      sku: "HOOD-BL-M",
      calculated_price: 60,
      inventory_level: 3,
      option_values: [{ option_display_name: "Size", label: "M" }],
    },
    {
      id: 702,
      sku: "HOOD-BL-L",
      calculated_price: 60,
      inventory_level: 0,
      option_values: [{ option_display_name: "Size", label: "L" }],
    },
  ],
};

const CAP = {
  id: 78,
  name: "Cap",
  price: 30,
  sale_price: 0,
  calculated_price: 30,
  availability: "available",
  inventory_tracking: "none",
  custom_url: { url: "/cap/" },
  variants: [{ id: 800, sku: "CAP", calculated_price: 30, option_values: [] }],
};

function routes(products, total = products.length) {
  return [
    { method: "GET", path: `${BASE}/v2/store`, reply: () => STORE },
    {
      method: "GET",
      path: `${BASE}/v3/catalog/products`,
      reply: () => ({ data: products, meta: { pagination: { total } } }),
    },
  ];
}

describe("bigcommerce_search_products", () => {
  it("returns price, sale price, stock per variant and the storefront link", async () => {
    const { calls } = mockFetch(routes([HOODIE, CAP], 9));
    const res = await server.call("bigcommerce_search_products", { query: " hoodie " });
    expect(res.isError).toBe(false);
    const search = calls.find((c) => c.path.endsWith("/catalog/products"));
    expect(search.query.get("keyword")).toBe("hoodie");
    expect(search.query.get("is_visible")).toBe("true");
    expect(search.query.get("include")).toBe("variants");
    const [hoodie, cap] = res.data.products;
    expect(hoodie).toMatchObject({
      name: "Hoodie",
      url: "https://shop.example/hoodie/",
      price: { amount: "60.00", currency: "USD" },
      regularPrice: { amount: "70.00" },
      inStock: true,
      stock: 3,
    });
    expect(hoodie.variants).toEqual([
      expect.objectContaining({ sku: "HOOD-BL-M", options: "Size: M", inStock: true, stock: 3 }),
      expect.objectContaining({ sku: "HOOD-BL-L", inStock: false, stock: 0 }),
    ]);
    expect(cap).toMatchObject({
      stockTracked: false,
      inStock: true,
      stock: null,
      regularPrice: null,
      variants: [],
    });
    expect(res.data.more).toMatch(/7 more/);
    expect(res.text).not.toMatch(/cost_price|12\.00/);
  });

  it("marks a disabled product as not purchasable", async () => {
    mockFetch(routes([{ ...CAP, availability: "disabled" }]));
    const res = await server.call("bigcommerce_search_products", { query: "cap" });
    expect(res.data.products[0].inStock).toBe(false);
  });

  it("says when nothing matches", async () => {
    mockFetch(routes([]));
    const res = await server.call("bigcommerce_search_products", { query: "kayak" });
    expect(res.data.message).toMatch(/No product matches "kayak"/);
  });

  it("caps the limit at 20", async () => {
    const { calls } = mockFetch(routes([]));
    await server.call("bigcommerce_search_products", { query: "x", limit: 99 });
    expect(calls.find((c) => c.path.endsWith("/catalog/products")).query.get("limit")).toBe("20");
  });

  it("maps a missing Products scope to SCOPE_MISSING", async () => {
    mockFetch([
      { method: "GET", path: `${BASE}/v2/store`, reply: () => STORE },
      {
        method: "GET",
        path: `${BASE}/v3/catalog/products`,
        reply: () => ({ status: 403, body: {} }),
      },
    ]);
    const res = await server.call("bigcommerce_search_products", { query: "x" });
    expect(res.error.code).toBe("SCOPE_MISSING");
  });
});
