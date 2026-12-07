import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch, NOBODY } = require("./harness");
const { PRODUCTS, SERVICES } = require("./fixtures");
const { registerCatalogTools, serviceItems } = require("../tools/catalog");

let server;
beforeEach(() => {
  process.env.CONTA_AZUL_ACCESS_TOKEN = "tok";
  process.env.CONTA_AZUL_MIN_INTERVAL_MS = "0";
  server = createFakeServer();
  registerCatalogTools(server);
});

const routes = () => [
  { path: "/v1/produtos", reply: ({ query }) => (query.get("busca") === "hdmi" ? PRODUCTS : { items: [] }) },
  { path: "/v1/servicos", reply: ({ query }) => (query.get("busca_textual") === "consultoria" ? SERVICES : [{ itens: [] }]) },
];

describe("conta_azul_search_catalog", () => {
  it("finds active products with price and stock, never the cost", async () => {
    const { calls } = mockFetch(routes());
    const res = await server.call("conta_azul_search_catalog", { query: " hdmi " }, NOBODY);
    expect(res.isError).toBe(false);
    expect(calls[0].query.get("status")).toBe("ATIVO");
    expect(res.data.results).toEqual([
      { kind: "product", product_id: "prod-1", name: "Cabo HDMI 2m", sku: "HDMI-2", ean: "7891234567895", price: 20.5, currency: "BRL", stock: 12, inStock: true },
      { kind: "product", product_id: "prod-2", name: "Cabo HDMI 5m", sku: "HDMI-5", price: 35, currency: "BRL", stock: 0, inStock: false },
    ]);
    expect(res.data.summary).toBe("Cabo HDMI 2m (SKU HDMI-2): R$ 20,50, 12 in stock | Cabo HDMI 5m (SKU HDMI-5): R$ 35,00, out of stock");
    expect(res.text).not.toMatch(/custo|cost/i);
  });

  it("finds active services and drops inactive ones", async () => {
    mockFetch(routes());
    const res = await server.call("conta_azul_search_catalog", { query: "consultoria", kind: "services" });
    expect(res.data.results).toEqual([
      { kind: "service", service_id: "srv-1", name: "Consultoria (hora)", code: "CONS-H", price: 150, currency: "BRL" },
    ]);
  });

  it("keeps only products in stock when asked", async () => {
    mockFetch(routes());
    const res = await server.call("conta_azul_search_catalog", { query: "hdmi", in_stock_only: true });
    expect(res.data.results.map((r) => r.sku)).toEqual(["HDMI-2"]);
  });

  it("returns NOT_FOUND with a hint, and BAD_INPUT for an empty query", async () => {
    mockFetch(routes());
    const none = await server.call("conta_azul_search_catalog", { query: "teclado" });
    expect(none.data.code).toBe("NOT_FOUND");
    expect(none.data.message).toMatch(/shorter name/);
    expect((await server.call("conta_azul_search_catalog", { query: "  " })).data.code).toBe("BAD_INPUT");
  });

  it("maps a provider outage to PROVIDER_DOWN after retrying", async () => {
    let n = 0;
    mockFetch([
      {
        path: "/v1/produtos",
        reply: () => {
          n += 1;
          return { status: 503, body: { error: "Erro interno. Tente novamente em instantes." } };
        },
      },
    ]);
    const res = await server.call("conta_azul_search_catalog", { query: "hdmi", kind: "products" });
    expect(res.data.code).toBe("PROVIDER_DOWN");
    expect(n).toBe(3);
  });

  it("reads the service list as an array of pages or as a single page", () => {
    expect(serviceItems(SERVICES)).toHaveLength(2);
    expect(serviceItems({ itens: [{ id: "a" }] })).toEqual([{ id: "a" }]);
    expect(serviceItems(null)).toEqual([]);
  });
});
