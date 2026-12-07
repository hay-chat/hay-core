import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { order, user, STATUSES } = require("./fixtures");
const { createFakeServer, mockFetch, verified, NOBODY, STAFF } = require("./harness");
const { registerCustomerTools, maskDocument } = require("../tools/customers");

function server() {
  const s = createFakeServer();
  registerCustomerTools(s);
  return s;
}

const ANA = verified({ email: "ana@example.com" });

function routes({ ids = [2042, 1990, 2100], rows } = {}) {
  return [
    { method: "GET", path: "/usuarios/email/ana@example.com", reply: () => user() },
    { method: "GET", path: "/usuarios/ana@example.com/pedidos", reply: () => ids.map((pedidoId) => ({ pedidoId, links: [] })) },
    {
      method: "GET",
      path: "/pedidos",
      reply: (ctx) =>
        rows ??
        ctx.query
          .get("listaPedidosIds")
          .split(",")
          .map((id) => order({ pedidoId: Number(id), situacaoPedidoId: 2 })),
    },
    { method: "GET", path: "/situacoesPedido", reply: () => STATUSES },
  ];
}

describe("wake_find_customer", () => {
  it("finds the verified customer with masked CPF and recent orders, newest first", async () => {
    const { calls } = mockFetch(routes());
    const res = await server().call("wake_find_customer", {}, ANA);
    expect(res.isError).toBe(false);
    expect(res.data).toMatchObject({
      id: 374362,
      name: "Ana Souza",
      email: "ana@example.com",
      document: "***.***.*17-23",
      phones: ["21987654321"],
      blocked: false,
      approved: true,
      orderCount: 3,
    });
    expect(res.data.recentOrders.map((o) => o.number)).toEqual([2100, 2042, 1990]);
    expect(res.data.recentOrders[0]).toMatchObject({ status: "Pago", total: "171.28", currency: "BRL" });
    expect(res.text).not.toMatch(/1234578|vip-interno|1980-10-01/);
    const list = calls.find((c) => c.path === "/pedidos");
    expect(list.query.get("listaPedidosIds")).toBe("2100,2042,1990");
  });

  it("refuses a caller nobody verified", async () => {
    const { calls } = mockFetch(routes());
    const res = await server().call("wake_find_customer", { email: "ana@example.com" }, NOBODY);
    expect(res.error.code).toBe("PRECONDITION");
    expect(calls).toEqual([]);
  });

  it("refuses to look up someone else's email", async () => {
    const { calls } = mockFetch(routes());
    const res = await server().call("wake_find_customer", { email: "eve@example.com" }, ANA);
    expect(res.error.code).toBe("PRECONDITION");
    expect(calls).toEqual([]);
  });

  it("returns NOT_FOUND for an unknown email", async () => {
    mockFetch([
      { method: "GET", path: "/usuarios/email/bob@example.com", reply: () => ({ status: 422, body: { resultadoOperacao: false, codigo: 1509, mensagem: "Usuário inexistente" } }) },
    ]);
    const res = await server().call("wake_find_customer", { email: "bob@example.com" }, STAFF);
    expect(res.error.code).toBe("NOT_FOUND");
    expect(res.error.message).toMatch(/wake_get_order/);
  });

  it("maps a refused token to AUTH_FAILED", async () => {
    mockFetch([{ method: "GET", path: "/usuarios/email/ana@example.com", reply: () => ({ status: 401, body: {} }) }]);
    const res = await server().call("wake_find_customer", {}, ANA);
    expect(res.error.code).toBe("AUTH_FAILED");
  });
});

describe("wake_list_customer_orders", () => {
  it("lists the newest orders up to the limit and says how many are older", async () => {
    mockFetch(routes({ ids: [1, 2, 3, 4, 5] }));
    const res = await server().call("wake_list_customer_orders", { limit: 2 }, ANA);
    expect(res.data.orders.map((o) => o.number)).toEqual([5, 4]);
    expect(res.data).toMatchObject({ email: "ana@example.com", total: 5, more: "3 older orders not shown." });
  });

  it("drops rows that belong to another customer", async () => {
    mockFetch(routes({ rows: [order({ pedidoId: 2042 }), order({ pedidoId: 2043, usuario: { email: "eve@example.com" } })] }));
    const res = await server().call("wake_list_customer_orders", {}, ANA);
    expect(res.data.orders.map((o) => o.number)).toEqual([2042]);
    expect(res.text).not.toMatch(/eve@/);
  });

  it("answers an empty list for a customer with no orders", async () => {
    mockFetch(routes({ ids: [] }));
    const res = await server().call("wake_list_customer_orders", {}, ANA);
    expect(res.data).toMatchObject({ total: 0, orders: [], more: null });
  });

  it("returns NOT_FOUND when there is no such customer", async () => {
    mockFetch([
      { method: "GET", path: "/usuarios/bob@example.com/pedidos", reply: () => ({ status: 404, body: {} }) },
      { method: "GET", path: "/usuarios/email/bob@example.com", reply: () => ({ status: 404, body: {} }) },
    ]);
    const res = await server().call("wake_list_customer_orders", { email: "bob@example.com" }, STAFF);
    expect(res.error.code).toBe("NOT_FOUND");
  });

  it("maps a rate limit to RATE_LIMITED", async () => {
    mockFetch([
      { method: "GET", path: "/usuarios/ana@example.com/pedidos", reply: () => ({ status: 429, body: {}, headers: { "Retry-After": "30" } }) },
    ]);
    const res = await server().call("wake_list_customer_orders", {}, ANA);
    expect(res.error.code).toBe("RATE_LIMITED");
  });
});

describe("maskDocument", () => {
  it("masks CPF and CNPJ", () => {
    expect(maskDocument("140.937.717-23")).toBe("***.***.*17-23");
    expect(maskDocument("12.345.678/0001-99")).toBe("**.***.***/0001-99");
    expect(maskDocument("")).toBeNull();
  });
});
