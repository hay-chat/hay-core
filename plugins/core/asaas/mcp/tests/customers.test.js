/**
 * Customer billing and subscription tools against a mocked API: identity rules
 * first, then the shape of what the agent gets.
 */
import { createRequire } from "node:module";
import { describe, it, expect, beforeEach, afterEach } from "vitest";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch } = require("./harness");
const { registerAll } = require("../index");
const f = require("./fixtures");

let server;
let savedKey;

beforeEach(() => {
  savedKey = process.env.ASAAS_API_KEY;
  process.env.ASAAS_API_KEY = "$aact_prod_test-key";
  server = createFakeServer();
  registerAll(server);
});

afterEach(() => {
  if (savedKey === undefined) delete process.env.ASAAS_API_KEY;
  else process.env.ASAAS_API_KEY = savedKey;
});

function billingRoutes({ customers = [f.customer()] } = {}) {
  return [
    { path: "/v3/customers", reply: ({ query }) => f.list(query.get("cpfCnpj") === "24971563792" || query.get("email") ? customers : []) },
    {
      path: "/v3/payments",
      reply: () =>
        f.list([
          f.payment({ id: "pay_a", status: "OVERDUE", dueDate: "2026-11-10" }),
          f.payment({ id: "pay_b", status: "PENDING", dueDate: "2026-12-10" }),
          f.paidPix({ id: "pay_c", dueDate: "2026-10-10" }),
          f.payment({ id: "pay_d", deleted: true }),
        ]),
    },
    { path: "/v3/subscriptions", reply: () => f.list([f.subscription()]) },
  ];
}

describe("asaas_find_customer", () => {
  it("returns open and overdue charges, recent ones and subscriptions after CPF + email match", async () => {
    const { calls } = mockFetch(billingRoutes());
    const res = await server.call("asaas_find_customer", {
      cpf_cnpj: "249.715.637-92",
      email: "ANA@example.com",
    });
    expect(res.isError).toBe(false);
    const [c] = res.data.customers;
    expect(c).toMatchObject({ customerId: "cus_000005219613", name: "Ana Souza", document: "*******3792" });
    expect(c.openCharges.map((p) => p.paymentId)).toEqual(["pay_b", "pay_a"]);
    expect(c.openTotal).toBe(300);
    expect(c.overdueCount).toBe(1);
    expect(c.recentCharges.map((p) => p.paymentId)).toEqual(["pay_c"]);
    expect(c.subscriptions[0]).toMatchObject({ subscriptionId: "sub_VXJBYgP2u0eO", active: true, cycle: "monthly" });
    expect(res.data.summary).toMatch(/2 open charge\(s\) totalling R\$ 300\.00, 1 overdue and 1 active subscription/);
    expect(res.text).not.toContain("Rua Um");
    expect(calls.find((c) => c.path === "/v3/payments").query.get("customer")).toBe("cus_000005219613");
  });

  it("matches the phone the customer gives", async () => {
    mockFetch(billingRoutes());
    const res = await server.call("asaas_find_customer", { cpf_cnpj: "24971563792", phone: "11 98765-4321" });
    expect(res.data.found).toBe(true);
  });

  it("refuses an email-only lookup from an unverified shopper, and a CPF without email/phone", async () => {
    const { calls } = mockFetch(billingRoutes());
    const emailOnly = await server.call("asaas_find_customer", { email: "ana@example.com" });
    expect(emailOnly.error.details.reason).toBe("IDENTITY_REQUIRED");
    const cpfOnly = await server.call("asaas_find_customer", { cpf_cnpj: "24971563792" });
    expect(cpfOnly.error.details.reason).toBe("IDENTITY_REQUIRED");
    expect(calls).toHaveLength(0);
  });

  it("refuses a mismatch without echoing anything from the record", async () => {
    const { calls } = mockFetch(billingRoutes());
    const res = await server.call("asaas_find_customer", { cpf_cnpj: "24971563792", email: "x@y.com" });
    expect(res.error.details.reason).toBe("IDENTITY_MISMATCH");
    expect(res.text).not.toMatch(/Ana|example\.com|9876/);
    expect(calls.some((c) => c.path === "/v3/payments")).toBe(false);
  });

  it("lets the verified customer look up by their own email, and staff by CPF alone", async () => {
    mockFetch(billingRoutes());
    const verified = await server.call("asaas_find_customer", {}, { trust: "verified", email: "ana@example.com" });
    expect(verified.data.found).toBe(true);
    const staff = await server.call("asaas_find_customer", { cpf_cnpj: "24971563792" }, { trust: "staff" });
    expect(staff.data.found).toBe(true);
    const other = await server.call("asaas_find_customer", {}, { trust: "verified", email: "bob@example.com" });
    expect(other.error.details.reason).toBe("IDENTITY_MISMATCH");
  });

  it("never opens someone else's billing for a verified customer who types their CPF and email", async () => {
    const { calls } = mockFetch(billingRoutes());
    const res = await server.call(
      "asaas_find_customer",
      { cpf_cnpj: "24971563792", email: "ana@example.com" },
      { trust: "verified", email: "bob@example.com" },
    );
    expect(res.error.details.reason).toBe("IDENTITY_MISMATCH");
    expect(calls.some((c) => c.path === "/v3/payments")).toBe(false);
  });

  it("rejects an invalid CPF and reports an unknown one as found=false", async () => {
    mockFetch(billingRoutes());
    const bad = await server.call("asaas_find_customer", { cpf_cnpj: "123", email: "ana@example.com" });
    expect(bad.error.code).toBe("BAD_INPUT");
    const unknown = await server.call("asaas_find_customer", { cpf_cnpj: "11144477735", email: "ana@example.com" });
    expect(unknown.data.found).toBe(false);
  });

  it("maps an auth failure on lookup to AUTH_FAILED", async () => {
    mockFetch([{ path: "/v3/customers", reply: () => ({ status: 401, body: { errors: [{ code: "invalid_access_token" }] } }) }]);
    const res = await server.call("asaas_find_customer", { cpf_cnpj: "24971563792", email: "ana@example.com" });
    expect(res.error.code).toBe("AUTH_FAILED");
    expect(res.error.message).toMatch(/Update the Asaas API key/);
  });
});

describe("asaas_get_subscription", () => {
  const routes = (sub = f.subscription()) => [
    { path: `/v3/subscriptions/${sub.id}`, reply: () => sub },
    { path: "/v3/customers/cus_000005219613", reply: () => f.customer() },
    {
      path: `/v3/subscriptions/${sub.id}/payments`,
      reply: () =>
        f.list([
          f.payment({ id: "pay_s1", subscription: sub.id, billingType: "BOLETO", status: "OVERDUE", dueDate: "2026-11-10" }),
          f.paidBoleto({ id: "pay_s0", subscription: sub.id, dueDate: "2026-10-10" }),
        ]),
    },
  ];

  it("returns status, next due date and the latest charges to the verified customer", async () => {
    mockFetch(routes());
    const res = await server.call(
      "asaas_get_subscription",
      { subscription_id: "sub_VXJBYgP2u0eO" },
      { trust: "verified", email: "ana@example.com" },
    );
    expect(res.data).toMatchObject({ active: true, status: "ACTIVE", value: 150, cycle: "monthly", matchedBy: "verified" });
    expect(res.data.openCharges.map((p) => p.paymentId)).toEqual(["pay_s1"]);
    expect(res.data.recentCharges.map((p) => p.paymentId)).toEqual(["pay_s0"]);
    expect(res.data.summary).toMatch(/^Plano Mensal: active, R\$ 150\.00 monthly, next charge due .*; 1 unpaid charge\(s\)\.$/);
  });

  it("refuses another verified customer, and an unverified caller, without listing charges", async () => {
    const { calls } = mockFetch(routes());
    const other = await server.call(
      "asaas_get_subscription",
      { subscription_id: "sub_VXJBYgP2u0eO" },
      { trust: "verified", email: "bob@example.com" },
    );
    expect(other.error.details.reason).toBe("IDENTITY_MISMATCH");
    const anonymous = await server.call("asaas_get_subscription", { subscription_id: "sub_VXJBYgP2u0eO" });
    expect(anonymous.error.details.reason).toBe("IDENTITY_REQUIRED");
    expect(calls.some((c) => c.path.endsWith("/payments"))).toBe(false);
  });

  it("lets staff open any subscription", async () => {
    mockFetch(routes());
    const res = await server.call("asaas_get_subscription", { subscription_id: "sub_VXJBYgP2u0eO" }, { trust: "staff" });
    expect(res.data.matchedBy).toBe("staff");
  });

  it("reports a removed or unknown subscription as NOT_FOUND", async () => {
    mockFetch([
      { path: "/v3/subscriptions/sub_gone", reply: () => f.subscription({ id: "sub_gone", deleted: true }) },
      { path: "/v3/subscriptions/sub_none", reply: () => ({ status: 404, body: null }) },
    ]);
    expect((await server.call("asaas_get_subscription", { subscription_id: "sub_gone" }, { trust: "staff" })).error.code).toBe("NOT_FOUND");
    expect((await server.call("asaas_get_subscription", { subscription_id: "sub_none" }, { trust: "staff" })).error.code).toBe("NOT_FOUND");
  });
});
