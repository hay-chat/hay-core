import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch } = require("./harness");
const { eduzzRoutes } = require("./fixtures");
const { registerProductTools } = require("../tools/products");
const { resetToken, settings } = require("../lib/client");

process.env.EDUZZ_CLIENT_ID = "client-id";
process.env.EDUZZ_CLIENT_SECRET = "client-secret";
settings.retryDelayMs = 0;

let server;
beforeEach(() => {
  resetToken();
  server = createFakeServer();
  registerProductTools(server);
});

describe("eduzz_list_products", () => {
  it("lists active products with price, payment type and methods", async () => {
    const { calls } = mockFetch(eduzzRoutes());
    const res = await server.call("eduzz_list_products");
    expect(res.isError).toBe(false);
    expect(res.data.count).toBe(2);
    expect(res.data.products[0]).toMatchObject({
      name: "Curso de Marketing Digital",
      payment: "one_time",
      price: 497,
      paymentMethods: ["Boleto", "Pix", "Credit card"],
    });
    expect(res.data.products[1].payment).toBe("subscription");
    expect(res.data.summary).toBe("Curso de Marketing Digital (BRL 497.00); Clube de Leitura (BRL 39.90)");
    expect(calls.some((c) => c.path.endsWith("/offers"))).toBe(false);
  });

  it("opens the offers when a query narrows to a few products", async () => {
    mockFetch(eduzzRoutes());
    const res = await server.call("eduzz_list_products", { query: "marketing" });
    expect(res.data.products[0].offers).toEqual([
      { name: "Oferta Base", default: true, price: 497, currency: "BRL", checkoutUrl: "https://chk.eduzz.com/6uiwvmo4" },
    ]);
  });

  it("includes inactive products only when asked, and says when nothing matches", async () => {
    mockFetch(eduzzRoutes());
    const all = await server.call("eduzz_list_products", { include_inactive: true });
    expect(all.data.count).toBe(3);
    const none = await server.call("eduzz_list_products", { query: "inexistente" });
    expect(none.data).toMatchObject({ found: false });
    expect(none.data.next).toContain("without `query`");
  });

  it("names the missing products scope", async () => {
    mockFetch([
      { method: "POST", path: "/oauth/token", reply: () => ({ access_token: "t" }) },
      { path: "/myeduzz/v1/products", reply: () => ({ status: 403, body: { message: "Permissão insuficiente" } }) },
    ]);
    const res = await server.call("eduzz_list_products");
    expect(res.error).toMatchObject({ code: "SCOPE_MISSING", message: expect.stringContaining("myeduzz_products_read") });
  });
});
