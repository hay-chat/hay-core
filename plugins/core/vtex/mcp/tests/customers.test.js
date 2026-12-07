import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { serverWithAllTools, mockFetch, verified, NOBODY } = require("./harness");
const { PROFILE, ORDER_ID, order, orderList, listItem } = require("./fixtures");

const CL = "/api/dataentities/CL/search";
const ORDERS = "/api/oms/pvt/orders";

/** Order details by id; the default order belongs to PROFILE (userProfileId user-123). */
function routes({
  profiles = [PROFILE],
  orders = orderList(),
  ordersStatus,
  details = { [ORDER_ID]: order() },
} = {}) {
  return [
    { path: CL, reply: () => profiles },
    {
      path: /^\/api\/oms\/pvt\/orders\/.+/,
      reply: (ctx) => {
        const found = details[decodeURIComponent(ctx.path.split("/").pop())];
        return found ?? { status: 404, body: { error: { message: "not found" } } };
      },
    },
    {
      path: ORDERS,
      reply: () => (ordersStatus ? { status: ordersStatus, body: "" } : orders),
    },
  ];
}

describe("vtex_find_customer", () => {
  it("finds a profile and recent orders by email (staff)", async () => {
    const server = serverWithAllTools();
    const { calls } = mockFetch(routes());
    const res = await server.call("vtex_find_customer", { email: " Ana@Example.com " });
    expect(res.data.found).toBe(true);
    expect(res.data.customer).toMatchObject({
      email: "ana@example.com",
      firstName: "Ana",
      document: "********909",
    });
    expect(res.data.recentOrders[0]).toMatchObject({
      orderId: "1268540501456-01",
      statusLabel: "Invoiced (shipped or ready to ship)",
      total: { amount: 159.9, currency: "BRL" },
    });
    const cl = calls.find((c) => c.path === CL);
    expect(cl.query.get("email")).toBe("ana@example.com");
    expect(cl.init.headers["REST-Range"]).toBe("resources=0-5");
    const list = calls.find((c) => c.path === ORDERS);
    expect(list.query.get("q")).toBe("ana@example.com");
    expect(list.query.get("per_page")).toBe("5");
    expect(list.query.get("orderBy")).toBe("creationDate,desc");
  });

  it("finds by CPF in any formatting", async () => {
    const server = serverWithAllTools();
    const { calls } = mockFetch(routes());
    const res = await server.call("vtex_find_customer", { document: "123.456.789-09" });
    expect(res.data.found).toBe(true);
    expect(calls.find((c) => c.path === CL).query.get("document")).toBe("12345678909");
    expect(calls.find((c) => c.path === ORDERS).query.get("q")).toBe("12345678909");
  });

  it("rejects a malformed CPF before calling VTEX", async () => {
    const server = serverWithAllTools();
    const { calls } = mockFetch(routes());
    const res = await server.call("vtex_find_customer", { document: "1234" });
    expect(res.error.code).toBe("BAD_INPUT");
    expect(calls).toEqual([]);
  });

  it("answers found=false when nothing matches", async () => {
    const server = serverWithAllTools();
    mockFetch(routes({ profiles: [], orders: orderList([]) }));
    const res = await server.call("vtex_find_customer", { email: "nobody@example.com" });
    expect(res.data.found).toBe(false);
  });

  it("gives a verified customer only their own record", async () => {
    const server = serverWithAllTools();
    const { calls } = mockFetch(routes());
    const own = await server.call("vtex_find_customer", {}, verified({ email: "ana@example.com" }));
    expect(own.data.found).toBe(true);
    expect(calls.find((c) => c.path === CL).query.get("email")).toBe("ana@example.com");

    const other = await server.call(
      "vtex_find_customer",
      { email: "bruno@example.com" },
      verified({ email: "ana@example.com" }),
    );
    expect(other.error.code).toBe("PRECONDITION");
  });

  it("lets a verified customer search by their CPF only when the profile is theirs", async () => {
    const server = serverWithAllTools();
    mockFetch(routes());
    const own = await server.call(
      "vtex_find_customer",
      { document: "12345678909" },
      verified({ email: "ana@example.com" }),
    );
    expect(own.data.found).toBe(true);

    const { calls } = mockFetch(routes());
    const other = await server.call(
      "vtex_find_customer",
      { document: "12345678909" },
      verified({ email: "bruno@example.com" }),
    );
    expect(other.error.code).toBe("PRECONDITION");
    expect(calls.some((c) => c.path === ORDERS)).toBe(false);
  });

  it("refuses an unverified caller", async () => {
    const server = serverWithAllTools();
    const { calls } = mockFetch(routes());
    const res = await server.call("vtex_find_customer", { email: "ana@example.com" }, NOBODY);
    expect(res.error.code).toBe("PRECONDITION");
    expect(calls).toEqual([]);
  });

  it("explains a missing Master Data permission", async () => {
    const server = serverWithAllTools();
    mockFetch([{ path: CL, reply: () => ({ status: 403, body: "Forbidden" }) }, ...routes()]);
    const res = await server.call("vtex_find_customer", { email: "ana@example.com" });
    expect(res.error.code).toBe("SCOPE_MISSING");
  });
});

describe("vtex_list_customer_orders", () => {
  it("pages a customer's orders, capping the page size", async () => {
    const server = serverWithAllTools();
    const items = [listItem(), listItem({ orderId: "1268540501457-01", status: "canceled" })];
    const details = {
      [ORDER_ID]: order(),
      "1268540501457-01": order({ orderId: "1268540501457-01", status: "canceled" }),
    };
    const { calls } = mockFetch(routes({ orders: orderList(items, 42), details }));
    const res = await server.call("vtex_list_customer_orders", {
      email: "ana@example.com",
      limit: 50,
      page: 2,
    });
    expect(res.data.items).toHaveLength(2);
    expect(res.data.items[1].statusLabel).toBe("Cancelled");
    expect(res.data.total).toBeUndefined();
    const list = calls.find((c) => c.path === ORDERS);
    expect(list.query.get("per_page")).toBe("20");
    expect(list.query.get("page")).toBe("2");
  });

  it("drops fulltext hits that are not the customer's own orders", async () => {
    const server = serverWithAllTools();
    const stranger = {
      email: "x1@ct.vtex.com.br",
      document: "98765432100",
      userProfileId: "user-999",
      firstName: "Ana",
      lastName: "Outra",
    };
    const items = [
      listItem(),
      listItem({ orderId: "2000000000001-01" }), // another Ana, matched by name
      listItem({ orderId: "2000000000002-01" }), // gone since the search
    ];
    const details = {
      [ORDER_ID]: order(),
      "2000000000001-01": order({ orderId: "2000000000001-01", clientProfileData: stranger }),
    };
    mockFetch(routes({ orders: orderList(items, 3), details }));
    const res = await server.call(
      "vtex_list_customer_orders",
      {},
      verified({ email: "ana@example.com" }),
    );
    expect(res.data.items.map((i) => i.orderId)).toEqual([ORDER_ID]);

    const byCpf = await server.call("vtex_find_customer", { document: "12345678909" });
    expect(byCpf.data.recentOrders.map((i) => i.orderId)).toEqual([ORDER_ID]);
  });

  it("cannot search an email with a plus sign and says what to do instead", async () => {
    const server = serverWithAllTools();
    const { calls } = mockFetch(routes());
    const res = await server.call("vtex_list_customer_orders", { email: "ana+loja@example.com" });
    expect(res.error.code).toBe("BAD_INPUT");
    expect(res.error.message).toMatch(/CPF/);
    expect(calls).toEqual([]);
  });

  it("reports rate limiting as retryable", async () => {
    const server = serverWithAllTools();
    mockFetch([
      { path: CL, reply: () => [PROFILE] },
      { path: ORDERS, reply: () => ({ status: 429, body: "", headers: { "Retry-After": "0" } }) },
    ]);
    const res = await server.call("vtex_list_customer_orders", { email: "ana@example.com" });
    expect(res.error.code).toBe("RATE_LIMITED");
    expect(res.error.retryable).toBe(true);
  });

  it("maps a bad token to AUTH_FAILED", async () => {
    const server = serverWithAllTools();
    mockFetch(routes({ ordersStatus: 401 }));
    const res = await server.call("vtex_list_customer_orders", { email: "ana@example.com" });
    expect(res.error.code).toBe("AUTH_FAILED");
  });
});
