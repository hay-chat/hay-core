/**
 * pagarme_find_customer against a mocked API: identity rules first, then the
 * lookup itself.
 */
import { createRequire } from "node:module";
import { describe, it, expect, beforeEach, afterEach } from "vitest";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch } = require("./harness");
const { registerCustomerTools } = require("../tools/customers");
const { CUSTOMER_META_KEY } = require("@hay/plugin-sdk/identity");
const { assertPaymentShape } = require("@hay/plugin-sdk/payment-provider");

const BASE = "/core/v5";
const verified = (email, phone = null) => ({
  _meta: { [CUSTOMER_META_KEY]: { trust: "verified", source: "webchat", email, phone } },
});
const staff = { _meta: { [CUSTOMER_META_KEY]: { trust: "staff" } } };

const ana = {
  id: "cus_ana1",
  name: "Ana Souza",
  email: "ana@example.com",
  document: "29704428685",
  type: "individual",
  phones: { mobile_phone: { country_code: "55", area_code: "11", number: "987654321" } },
};
const bruno = { ...ana, id: "cus_bruno", name: "Bruno", email: "bruno@example.com", phones: {} };

const charge = (id, customerId, created) => ({
  id,
  amount: 5000,
  paid_amount: 5000,
  status: "paid",
  currency: "BRL",
  payment_method: "credit_card",
  created_at: created,
  customer: { id: customerId },
  last_transaction: {
    status: "captured",
    qr_code: "000201-should-never-appear",
  },
});

function routes({ list = [ana], customers = { cus_ana1: ana, cus_bruno: bruno } } = {}) {
  return mockFetch([
    { path: `${BASE}/customers`, reply: () => ({ data: list, paging: { total: list.length } }) },
    {
      path: /^\/core\/v5\/customers\/cus_/,
      reply: ({ path }) => customers[path.split("/").pop()] || { status: 404, body: {} },
    },
    {
      path: `${BASE}/charges`,
      reply: ({ query }) => ({
        data: [
          charge(
            `ch_${query.get("customer_id")}_1`,
            query.get("customer_id"),
            "2026-10-01T10:00:00Z",
          ),
          charge(
            `ch_${query.get("customer_id")}_2`,
            query.get("customer_id"),
            "2026-10-05T10:00:00Z",
          ),
        ],
      }),
    },
  ]);
}

let server;
let env;

beforeEach(() => {
  env = process.env.PAGARME_SECRET_KEY;
  process.env.PAGARME_SECRET_KEY = "sk_test_abc123";
  server = createFakeServer();
  registerCustomerTools(server);
});

afterEach(() => {
  if (env === undefined) delete process.env.PAGARME_SECRET_KEY;
  else process.env.PAGARME_SECRET_KEY = env;
});

describe("pagarme_find_customer", () => {
  it("finds the verified customer by their email with their charges, newest first", async () => {
    const { calls } = routes();
    const res = await server.call("pagarme_find_customer", {}, verified("Ana@Example.com"));
    expect(res.data.found).toBe(true);
    expect(res.data.customers[0]).toMatchObject({
      id: "cus_ana1",
      email: "ana@example.com",
      phone: "5511987654321",
    });
    expect(res.data.payments.map((p) => p.paymentId)).toEqual(["ch_cus_ana1_2", "ch_cus_ana1_1"]);
    for (const p of res.data.payments) expect(assertPaymentShape(p)).toEqual([]);
    expect(res.text).not.toContain("000201");
    expect(calls[0].query.get("email")).toBe("Ana@Example.com");
  });

  it("refuses another customer's email and unverified callers", async () => {
    const { calls } = routes();
    const other = await server.call(
      "pagarme_find_customer",
      { email: "bruno@example.com" },
      verified("ana@example.com"),
    );
    expect(other.error.code).toBe("PRECONDITION");
    const anon = await server.call("pagarme_find_customer", { email: "ana@example.com" });
    expect(anon.error.code).toBe("PRECONDITION");
    expect(calls).toHaveLength(0);
  });

  it("by CPF returns only a record that matches the verified customer", async () => {
    routes({ list: [ana, bruno] });
    const mine = await server.call(
      "pagarme_find_customer",
      { document: "297.044.286-85" },
      verified("ana@example.com"),
    );
    expect(mine.data.customers.map((c) => c.id)).toEqual(["cus_ana1"]);
    const notMine = await server.call(
      "pagarme_find_customer",
      { document: "297.044.286-85" },
      verified("carla@example.com"),
    );
    expect(notMine.data.found).toBe(false);
    expect(notMine.text).not.toContain("Ana");
  });

  it("lets staff search any email, and matches emails exactly", async () => {
    routes({ list: [bruno, { ...ana, id: "cus_x", email: "xana@example.com" }] });
    const res = await server.call("pagarme_find_customer", { email: "bruno@example.com" }, staff);
    expect(res.data.customers.map((c) => c.id)).toEqual(["cus_bruno"]);
  });

  it("validates the document and reports found=false when nothing matches", async () => {
    routes({ list: [] });
    const bad = await server.call("pagarme_find_customer", { document: "123" }, staff);
    expect(bad.error.code).toBe("BAD_INPUT");
    const none = await server.call("pagarme_find_customer", { email: "nobody@example.com" }, staff);
    expect(none.data.found).toBe(false);
  });

  it("maps a 401 to AUTH_FAILED", async () => {
    mockFetch([{ path: `${BASE}/customers`, reply: () => ({ status: 401, body: {} }) }]);
    const res = await server.call("pagarme_find_customer", {}, verified("ana@example.com"));
    expect(res.error.code).toBe("AUTH_FAILED");
  });
});
