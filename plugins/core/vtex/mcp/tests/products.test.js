import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { serverWithAllTools, mockFetch } = require("./harness");

const SEARCH = "/api/catalog_system/pub/products/search";
const INVENTORY = /^\/api\/logistics\/pvt\/inventory\/skus\/(.+)$/;

function sku(itemId, name, offer = {}) {
  return {
    itemId,
    name,
    nameComplete: `Tênis Corrida ${name}`,
    ean: "7890000000017",
    referenceId: [{ Key: "RefId", Value: `REF-${itemId}` }],
    sellers: [
      {
        sellerId: "1",
        sellerName: "Loja",
        sellerDefault: true,
        commertialOffer: {
          Price: 149.9,
          ListPrice: 199.9,
          AvailableQuantity: 7,
          IsAvailable: true,
          ...offer,
        },
      },
    ],
  };
}

function product(items) {
  return {
    productId: "35",
    productName: "Tênis Corrida",
    brand: "Marca",
    link: "https://mystore.vtexcommercestable.com.br/tenis-corrida/p",
    description: "<p>Leve e <b>confortável</b>.</p>",
    items,
  };
}

const balance = (rows) => ({ skuId: "1", balance: rows });

describe("vtex_search_products", () => {
  it("searches by words and returns SKUs with price and availability", async () => {
    const server = serverWithAllTools();
    const { calls } = mockFetch([
      { path: SEARCH, reply: () => ({ status: 206, body: [product([sku("1", "42")])] }) },
    ]);
    const res = await server.call("vtex_search_products", { query: "tênis corrida" });
    expect(res.data.found).toBe(true);
    const [p] = res.data.products;
    expect(p.description).toBe("Leve e confortável .");
    expect(p.skus[0]).toMatchObject({
      skuId: "1",
      refId: "REF-1",
      price: 149.9,
      listPrice: 199.9,
      available: true,
      availableQuantity: 7,
    });
    expect(calls[0].query.get("ft")).toBe("tênis corrida");
    expect(calls[0].query.get("_from")).toBe("0");
    expect(calls[0].query.get("_to")).toBe("4");
  });

  it("filters by SKU id, RefId or EAN", async () => {
    const server = serverWithAllTools();
    const { calls } = mockFetch([{ path: SEARCH, reply: () => [product([sku("1", "42")])] }]);
    await server.call("vtex_search_products", { sku_id: "1" });
    await server.call("vtex_search_products", { ref_id: "REF-1" });
    await server.call("vtex_search_products", { ean: "7890000000017" });
    expect(calls.map((c) => c.query.get("fq"))).toEqual([
      "skuId:1",
      "alternateIds_RefId:REF-1",
      "alternateIds_Ean:7890000000017",
    ]);
  });

  it("answers found=false on no match and BAD_INPUT on no criteria", async () => {
    const server = serverWithAllTools();
    mockFetch([{ path: SEARCH, reply: () => [] }]);
    expect((await server.call("vtex_search_products", { query: "zzz" })).data.found).toBe(false);
    expect((await server.call("vtex_search_products", {})).error.code).toBe("BAD_INPUT");
  });

  it("reports VTEX outages as PROVIDER_DOWN", async () => {
    const server = serverWithAllTools();
    mockFetch([{ path: SEARCH, reply: () => ({ status: 503, body: "down" }) }]);
    const res = await server.call("vtex_search_products", { query: "x" });
    expect(res.error.code).toBe("PROVIDER_DOWN");
  }, 10000);
});

describe("vtex_check_inventory", () => {
  it("sums available stock per warehouse for a SKU id", async () => {
    const server = serverWithAllTools();
    const { calls } = mockFetch([
      {
        path: INVENTORY,
        reply: () =>
          balance([
            {
              warehouseId: "a",
              warehouseName: "CD São Paulo",
              totalQuantity: 10,
              reservedQuantity: 3,
            },
            {
              warehouseId: "b",
              warehouseName: "Loja Centro",
              totalQuantity: 1,
              reservedQuantity: 2,
            },
          ]),
      },
    ]);
    const res = await server.call("vtex_check_inventory", { sku_id: "1" });
    expect(res.data).toMatchObject({
      skuId: "1",
      inStock: true,
      totalAvailable: 7,
      unlimited: false,
    });
    expect(res.data.warehouses).toEqual([
      { warehouse: "CD São Paulo", unlimited: false, available: 7 },
      { warehouse: "Loja Centro", unlimited: false, available: 0 },
    ]);
    expect(calls[0].path).toBe("/api/logistics/pvt/inventory/skus/1");
  });

  it("resolves a single SKU from a RefId, and lists candidates when several match", async () => {
    const server = serverWithAllTools();
    mockFetch([
      {
        path: SEARCH,
        reply: (ctx) =>
          ctx.query.get("fq")
            ? [product([sku("9", "40")])]
            : [product([sku("1", "41"), sku("2", "42")])],
      },
      {
        path: INVENTORY,
        reply: () => balance([{ warehouseName: "CD", hasUnlimitedQuantity: true }]),
      },
    ]);
    const one = await server.call("vtex_check_inventory", { ref_id: "REF-9" });
    expect(one.data).toMatchObject({
      skuId: "9",
      inStock: true,
      unlimited: true,
      totalAvailable: null,
    });

    const many = await server.call("vtex_check_inventory", { query: "tênis" });
    expect(many.data.ambiguous).toBe(true);
    expect(many.data.matches.map((m) => m.skuId)).toEqual(["1", "2"]);
  });

  it("returns NOT_FOUND for an unknown SKU", async () => {
    const server = serverWithAllTools();
    mockFetch([]);
    const res = await server.call("vtex_check_inventory", { sku_id: "404" });
    expect(res.error.code).toBe("NOT_FOUND");
    expect(res.error.message).toMatch(/vtex_search_products/);
  });

  it("explains a missing Logistics permission", async () => {
    const server = serverWithAllTools();
    mockFetch([{ path: INVENTORY, reply: () => ({ status: 403, body: "Forbidden" }) }]);
    const res = await server.call("vtex_check_inventory", { sku_id: "1" });
    expect(res.error.code).toBe("SCOPE_MISSING");
  });
});
