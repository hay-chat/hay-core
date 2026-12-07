import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch } = require("./harness");
const { kiwifyRoutes } = require("./fixtures");
const { registerProductTools } = require("../tools/products");
const { resetToken, settings } = require("../lib/client");
const { resetProductCache } = require("../lib/products");

process.env.KIWIFY_CLIENT_ID = "client-id";
process.env.KIWIFY_CLIENT_SECRET = "client-secret";
process.env.KIWIFY_ACCOUNT_ID = "acct-1";
settings.retryDelayMs = 0;

let server;
beforeEach(() => {
  resetToken();
  resetProductCache();
  server = createFakeServer();
  registerProductTools(server);
});

describe("kiwify_list_products", () => {
  it("lists active products with prices, without opening each one", async () => {
    const { calls } = mockFetch(kiwifyRoutes());
    const res = await server.call("kiwify_list_products");
    expect(res.isError).toBe(false);
    expect(res.data.products.map((p) => p.name)).toEqual(["Curso de Fotografia", "Clube do Livro"]);
    expect(res.data.products[0]).toMatchObject({ price: 197, currency: "BRL", payment: "one_time" });
    expect(res.data.summary).toBe("Curso de Fotografia (BRL 197.00); Clube do Livro");
    expect(calls.filter((c) => c.path.startsWith("/v1/products/"))).toHaveLength(0);
  });

  it("finds a product by name regardless of accents and adds its plans", async () => {
    mockFetch(kiwifyRoutes());
    const res = await server.call("kiwify_list_products", { query: "CLUBE" });
    expect(res.data.products).toEqual([
      expect.objectContaining({
        name: "Clube do Livro",
        payment: "subscription",
        plans: [{ name: "Mensal", frequency: "monthly", price: 29.9, currency: "BRL", trialDays: 7 }],
      }),
    ]);
    const foto = await server.call("kiwify_list_products", { query: "fotografía" });
    expect(foto.data.products[0].offers).toEqual([{ name: "Black Friday", price: 147, currency: "BRL" }]);
  });

  it("includes inactive products only when asked", async () => {
    mockFetch(kiwifyRoutes());
    const res = await server.call("kiwify_list_products", { include_inactive: true });
    expect(res.data.count).toBe(3);
  });

  it("says what to do when nothing matches", async () => {
    mockFetch(kiwifyRoutes());
    const res = await server.call("kiwify_list_products", { query: "yoga" });
    expect(res.data.found).toBe(false);
    expect(res.data.next).toContain("without `query`");
  });

  it("maps a bad API key to AUTH_FAILED", async () => {
    process.env.KIWIFY_CLIENT_SECRET = "wrong";
    try {
      mockFetch(kiwifyRoutes());
      const res = await server.call("kiwify_list_products");
      expect(res.error.code).toBe("AUTH_FAILED");
      expect(res.error.message).toContain("client ID or client secret");
    } finally {
      process.env.KIWIFY_CLIENT_SECRET = "client-secret";
    }
  });
});
