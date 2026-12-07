import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { BASE, makeCustomer } = require("./fixtures");
const { createFakeServer, mockFetch, verified, NOBODY } = require("./harness");
const { registerCartTools } = require("../tools/carts");
const toolRisk = require("../tool-risk");

let server;
beforeEach(() => {
  server = createFakeServer();
  registerCartTools(server);
});

function cart(overrides = {}) {
  return {
    id: 111,
    customer_id: 77,
    token: "cart-token",
    totalizers: { subtotal: 20, discount: 0, shipment: 9.16, total: 29.16 },
    tracking_data: { name: "Ana Souza", email: "ana@example.com" },
    last_transaction_status: "refused",
    simulate_url: "https://loja.test/cart?cart_token=cart-token&customerToken=SECRET",
    unauth_simulate_url: "https://loja.test/cart?cart_token=cart-token&forceLogout=1",
    created_at: { date: "2026-12-01 10:00:00.000000" },
    updated_at: { date: "2026-12-01 10:05:00.000000" },
    customer: { data: makeCustomer() },
    items: {
      data: [
        {
          id: 5,
          quantity: 2,
          price: 10,
          sku: { data: { sku: "CAM-AZ-M", title: "Camiseta Azul M" } },
        },
      ],
    },
    ...overrides,
  };
}

describe("yampi_find_abandoned_carts", () => {
  it("returns the customer's carts with the sign-in-free recovery link only", async () => {
    const other = cart({
      id: 112,
      customer: { data: makeCustomer({ email: "anabela@example.com" }) },
      tracking_data: {},
    });
    const { calls } = mockFetch([
      { method: "GET", path: `${BASE}/checkout/carts`, reply: () => ({ data: [other, cart()] }) },
    ]);
    const { data, text } = await server.call("yampi_find_abandoned_carts", {
      email: "ana@example.com",
    });
    expect(calls[0].query.get("q")).toBe("ana@example.com");
    expect(data.carts).toHaveLength(1);
    expect(data.carts[0]).toMatchObject({
      id: 111,
      lastPaymentStatus: "refused",
      recoveryUrl: "https://loja.test/cart?cart_token=cart-token&forceLogout=1",
      totals: { total: { amount: "29.16", currency: "BRL" } },
    });
    expect(data.carts[0].items[0]).toMatchObject({ name: "Camiseta Azul M", quantity: 2 });
    expect(text).not.toMatch(/customerToken|SECRET|customer-secret-token/);
  });

  it("says found=false when no cart matches", async () => {
    mockFetch([{ method: "GET", path: `${BASE}/checkout/carts`, reply: () => ({ data: [] }) }]);
    const { data } = await server.call("yampi_find_abandoned_carts", { email: "ana@example.com" });
    expect(data.found).toBe(false);
  });

  it("is customer data: refuses when nobody is verified", async () => {
    expect(toolRisk.customerData).toContain("yampi_find_abandoned_carts");
    const { calls } = mockFetch([]);
    const res = await server.call(
      "yampi_find_abandoned_carts",
      { email: "ana@example.com" },
      NOBODY,
    );
    expect(res.error.code).toBe("PRECONDITION");
    expect(calls).toHaveLength(0);
  });

  it("uses the verified customer's own email", async () => {
    const { calls } = mockFetch([
      { method: "GET", path: `${BASE}/checkout/carts`, reply: () => ({ data: [cart()] }) },
    ]);
    const { data } = await server.call(
      "yampi_find_abandoned_carts",
      {},
      verified({ email: "ana@example.com" }),
    );
    expect(calls[0].query.get("q")).toBe("ana@example.com");
    expect(data.found).toBe(true);
  });

  it("maps a 403 to SCOPE_MISSING", async () => {
    mockFetch([
      { method: "GET", path: `${BASE}/checkout/carts`, reply: () => ({ status: 403, body: {} }) },
    ]);
    const res = await server.call("yampi_find_abandoned_carts", { email: "ana@example.com" });
    expect(res.error.code).toBe("SCOPE_MISSING");
  });
});
