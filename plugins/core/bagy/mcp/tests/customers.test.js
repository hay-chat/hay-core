import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { P, useEnv, makeCustomer, makeOrder } = require("./fixtures");
const { createFakeServer, mockFetch, verified, NOBODY } = require("./harness");
const { registerCustomerTools } = require("../tools/customers");

let server;
beforeEach(() => {
  useEnv();
  server = createFakeServer();
  registerCustomerTools(server);
});

const customer = makeCustomer();

function routes({ list = [customer], orders = [makeOrder()] } = {}) {
  return [
    {
      method: "GET",
      path: `${P}/customers`,
      reply: (ctx) => {
        const rows = list.filter((c) => {
          if (ctx.query.get("email")) return c.email === ctx.query.get("email");
          if (ctx.query.get("cpf")) return c.cpf === ctx.query.get("cpf");
          if (ctx.query.get("cnpj")) return c.cnpj === ctx.query.get("cnpj");
          return true;
        });
        if (!rows.length) return { status: 404, body: { code: 404, name: "No records found" } };
        return { paging: { total: rows.length }, Customers: rows.map((c) => ({ Customer: c })) };
      },
    },
    { method: "GET", path: `${P}/customers/21`, reply: () => ({ Customer: customer }) },
    {
      method: "GET",
      path: `${P}/orders`,
      reply: (ctx) => ({
        paging: { total: 12 },
        Orders: orders
          .filter((o) => o.customer_id === ctx.query.get("customer_id"))
          .map((o) => ({ Order: o })),
      }),
    },
  ];
}

describe("bagy_find_customer", () => {
  it("finds by exact email with recent orders, newest first", async () => {
    const { calls } = mockFetch(routes());
    const res = await server.call("bagy_find_customer", { email: " danilo@example.com " });
    expect(res.data).toMatchObject({
      found: true,
      customer: { id: "21", name: "Danilo Ribeiro", phone: "18999898989" },
      orderCount: 12,
    });
    expect(res.data.recentOrders[0]).toMatchObject({ orderNumber: "1167", status: "A ENVIAR" });
    // The CPF is masked; internal fields never leave.
    expect(res.data.customer.document).toBe("***.***.*00-40");
    expect(res.text).not.toMatch(/00474780040|observation|store_note/);
    const orderCall = calls.find((c) => c.path === `${P}/orders`);
    expect(orderCall.query.get("sort")).toBe("id_desc");
    expect(orderCall.query.get("limit")).toBe("5");
  });

  it("finds by CPF typed with punctuation", async () => {
    mockFetch(routes());
    const res = await server.call("bagy_find_customer", { document: "004.747.800-40" });
    expect(res.data.found).toBe(true);
  });

  it("finds a CNPJ stored with punctuation", async () => {
    const company = makeCustomer({ cpf: "", cnpj: "12.345.678/0001-90" });
    mockFetch(routes({ list: [company] }));
    const res = await server.call("bagy_find_customer", { document: "12345678000190" });
    expect(res.data.found).toBe(true);
  });

  it("answers found=false (not an error) when nothing matches", async () => {
    mockFetch(routes({ list: [] }));
    const res = await server.call("bagy_find_customer", { email: "nobody@example.com" });
    expect(res.isError).toBe(false);
    expect(res.data.found).toBe(false);
  });

  it("refuses a malformed document", async () => {
    const { calls } = mockFetch(routes());
    const res = await server.call("bagy_find_customer", { document: "123" });
    expect(res.error.code).toBe("BAD_INPUT");
    expect(calls).toHaveLength(0);
  });

  it("lets a verified customer find only themselves", async () => {
    mockFetch(routes());
    const own = await server.call(
      "bagy_find_customer",
      {},
      verified({ email: "danilo@example.com" }),
    );
    expect(own.data.found).toBe(true);

    const other = await server.call(
      "bagy_find_customer",
      { email: "someone@else.com" },
      verified({ email: "danilo@example.com" }),
    );
    expect(other.error.code).toBe("PRECONDITION");

    // Someone else's CPF answers exactly like a CPF nobody has: no existence oracle.
    const otherCpf = await server.call(
      "bagy_find_customer",
      { document: "00474780040" },
      verified({ email: "intruder@example.com" }),
    );
    expect(otherCpf.isError).toBe(false);
    expect(otherCpf.data.found).toBe(false);
    expect(otherCpf.text).not.toMatch(/Danilo|danilo/);

    mockFetch(routes({ list: [] }));
    const unknownCpf = await server.call(
      "bagy_find_customer",
      { document: "00474780040" },
      verified({ email: "intruder@example.com" }),
    );
    expect(unknownCpf.text).toBe(otherCpf.text);
  });

  it("refuses an unverified caller", async () => {
    const { calls } = mockFetch(routes());
    const res = await server.call("bagy_find_customer", { email: "danilo@example.com" }, NOBODY);
    expect(res.error.code).toBe("PRECONDITION");
    expect(calls).toHaveLength(0);
  });

  it("maps a rejected access key to AUTH_FAILED", async () => {
    mockFetch([
      { method: "GET", path: `${P}/customers`, reply: () => ({ status: 401, body: { code: 401 } }) },
    ]);
    const res = await server.call("bagy_find_customer", { email: "danilo@example.com" });
    expect(res.error.code).toBe("AUTH_FAILED");
  });

  it("maps a store-side failure to PROVIDER_DOWN", async () => {
    mockFetch([
      { method: "GET", path: `${P}/customers`, reply: () => ({ status: 503, body: {} }) },
    ]);
    const res = await server.call("bagy_find_customer", { email: "danilo@example.com" });
    expect(res.error.code).toBe("PROVIDER_DOWN");
  }, 15000);
});

describe("bagy_list_customer_orders", () => {
  it("pages the customer's orders", async () => {
    const { calls } = mockFetch(routes());
    const res = await server.call("bagy_list_customer_orders", {
      email: "danilo@example.com",
      page: 2,
    });
    expect(res.data).toMatchObject({ found: true, page: 2, total: 12, hasMore: false });
    const orderCall = calls.find((c) => c.path === `${P}/orders`);
    expect(orderCall.query.get("page")).toBe("2");
    expect(orderCall.query.get("customer_id")).toBe("21");
  });

  it("drops rows of other customers if the store ignores the filter", async () => {
    mockFetch([
      ...routes().filter((r) => r.path !== `${P}/orders`),
      {
        method: "GET",
        path: `${P}/orders`,
        reply: () => ({
          paging: { total: 2 },
          Orders: [
            { Order: makeOrder() },
            { Order: makeOrder({ id: "1168", customer_id: "99" }) },
          ],
        }),
      },
    ]);
    const res = await server.call(
      "bagy_list_customer_orders",
      {},
      verified({ email: "danilo@example.com" }),
    );
    expect(res.data.orders.map((o) => o.orderNumber)).toEqual(["1167"]);
    expect(res.data.total).toBeNull();
    expect(res.text).not.toMatch(/1168/);
  });

  it("refuses an unverified caller without calling the store", async () => {
    const { calls } = mockFetch(routes());
    const res = await server.call(
      "bagy_list_customer_orders",
      { email: "danilo@example.com" },
      NOBODY,
    );
    expect(res.error.code).toBe("PRECONDITION");
    expect(calls).toHaveLength(0);
  });
});
