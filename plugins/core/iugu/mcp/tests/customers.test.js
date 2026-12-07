/**
 * Customer billing, subscription and cancellation tools against a mocked API:
 * identity rules first, then the shape of what the agent gets.
 */
import { createRequire } from "node:module";
import { describe, it, expect, beforeEach, afterEach } from "vitest";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch } = require("./harness");
const { registerAll } = require("../index");
const f = require("./fixtures");

const VERIFIED = { trust: "verified", source: "webchat", email: "ana@example.com" };
const STRANGER = { trust: "verified", source: "webchat", email: "eve@example.com" };
const STAFF = { trust: "staff" };
const SUB_PATH = `/v1/subscriptions/${f.SUBSCRIPTION_ID}`;

let server;
let savedToken;

beforeEach(() => {
  savedToken = process.env.IUGU_API_TOKEN;
  process.env.IUGU_API_TOKEN = "TEST_TOKEN_0123456789ABCDEF";
  server = createFakeServer();
  registerAll(server);
});

afterEach(() => {
  if (savedToken === undefined) delete process.env.IUGU_API_TOKEN;
  else process.env.IUGU_API_TOKEN = savedToken;
});

const posts = (calls) => calls.filter((c) => c.method !== "GET");

function billingRoutes({ customers = [f.customer()], looseInvoices = [] } = {}) {
  return [
    { path: "/v1/customers", reply: () => f.list(customers) },
    { path: `/v1/customers/${f.CUSTOMER_ID}`, reply: () => f.customer() },
    {
      path: "/v1/invoices",
      reply: ({ query }) =>
        query.get("customer_id")
          ? f.list([
              f.invoice({ id: "A".repeat(32), due_date: "2026-11-10" }),
              f.invoice({ id: "B".repeat(32), due_date: "2099-12-10" }),
              f.paidPix({ id: "C".repeat(32), due_date: "2026-10-10" }),
              f.invoice({ id: "D".repeat(32), status: "draft" }),
            ])
          : f.list(looseInvoices),
    },
    { path: "/v1/subscriptions", reply: () => f.list([f.subscription()]) },
  ];
}

describe("iugu_find_customer", () => {
  it("returns open and overdue invoices, recent ones and subscriptions for the verified customer", async () => {
    const { calls } = mockFetch(billingRoutes());
    const res = await server.call("iugu_find_customer", {}, VERIFIED);
    expect(res.isError).toBe(false);
    const [c] = res.data.customers;
    expect(c).toMatchObject({
      customerId: f.CUSTOMER_ID,
      name: "Ana Souza",
      document: "*******3792",
    });
    expect(c.openInvoices.map((p) => p.paymentId)).toEqual(["B".repeat(32), "A".repeat(32)]);
    expect(c.openTotal).toBe(300);
    expect(c.overdueCount).toBe(1);
    expect(c.recentInvoices.map((p) => p.paymentId)).toEqual(["C".repeat(32)]);
    expect(c.subscriptions[0]).toMatchObject({
      subscriptionId: f.SUBSCRIPTION_ID,
      status: "active",
      value: 49.9,
    });
    expect(res.data.summary).toMatch(
      /2 open invoice\(s\) totalling R\$ 300\.00, 1 overdue and 1 active subscription/,
    );
    expect(calls[0].query.get("query")).toBe("ana@example.com");
  });

  it("never returns notes, custom variables, logs, addresses or payment links", async () => {
    mockFetch(billingRoutes());
    const res = await server.call("iugu_find_customer", {}, VERIFIED);
    for (const leak of [
      "internal",
      "secret-123",
      "staff@business.com",
      "Rua Um",
      "checkout.iugu.com",
      f.PIX_TEXT,
      "financeiro@",
    ]) {
      expect(res.text).not.toContain(leak);
    }
  });

  it("refuses an unverified caller, and a verified one asking for someone else", async () => {
    const { calls } = mockFetch(billingRoutes());
    expect(
      (await server.call("iugu_find_customer", { email: "ana@example.com" })).error.details.reason,
    ).toBe("IDENTITY_REQUIRED");
    const other = await server.call("iugu_find_customer", { email: "ana@example.com" }, STRANGER);
    expect(other.error.code).toBe("PRECONDITION");
    expect(calls).toHaveLength(0);
  });

  it("drops search hits whose email is not exactly the customer's (Iugu's query is fuzzy)", async () => {
    mockFetch(
      billingRoutes({
        customers: [f.customer({ email: "ana@example.com.br", id: "E".repeat(32) })],
      }),
    );
    const res = await server.call("iugu_find_customer", {}, VERIFIED);
    expect(res.data.found).toBe(false);
    expect(res.text).not.toContain("E".repeat(32));
  });

  it("lets staff narrow by CPF/CNPJ and says when several customers match", async () => {
    const twin = f.customer({ id: "F".repeat(32), cpf_cnpj: "11222333000181" });
    mockFetch(billingRoutes({ customers: [f.customer(), twin] }));
    const both = await server.call("iugu_find_customer", { email: "ana@example.com" }, STAFF);
    expect(both.data.ambiguous).toBe(true);
    const one = await server.call(
      "iugu_find_customer",
      { email: "ana@example.com", cpf_cnpj: "11.222.333/0001-81" },
      STAFF,
    );
    expect(one.data.customers.map((c) => c.customerId)).toEqual(["F".repeat(32)]);
    expect((await server.call("iugu_find_customer", { cpf_cnpj: "123" }, STAFF)).error.code).toBe(
      "BAD_INPUT",
    );
  });

  it("falls back to invoices sent to the email when there is no customer record", async () => {
    mockFetch(
      billingRoutes({
        customers: [],
        looseInvoices: [
          f.invoice({ customer_id: null }),
          f.invoice({ id: "9".repeat(32), email: "eve@example.com", customer_id: null }),
        ],
      }),
    );
    const res = await server.call("iugu_find_customer", {}, VERIFIED);
    expect(res.data.found).toBe(true);
    expect(res.data.invoicesWithoutCustomerRecord.openInvoices.map((p) => p.paymentId)).toEqual([
      f.INVOICE_ID,
    ]);
  });

  it("answers found=false when Iugu has nothing for the email", async () => {
    mockFetch(billingRoutes({ customers: [] }));
    expect((await server.call("iugu_find_customer", {}, VERIFIED)).data.found).toBe(false);
  });

  it("maps a rejected token to AUTH_FAILED", async () => {
    mockFetch([
      { path: "/v1/customers", reply: () => ({ status: 401, body: { errors: "Unauthorized" } }) },
    ]);
    expect((await server.call("iugu_find_customer", {}, VERIFIED)).error.code).toBe("AUTH_FAILED");
  });
});

describe("iugu_get_subscription", () => {
  const routes = (s = f.subscription()) => [
    { path: SUB_PATH, reply: () => s },
    { path: `/v1/customers/${f.CUSTOMER_ID}`, reply: () => f.customer() },
  ];

  it("returns status, plan and recent invoices without links or logs for the owner", async () => {
    mockFetch(routes());
    const res = await server.call(
      "iugu_get_subscription",
      { subscription_id: f.SUBSCRIPTION_ID },
      VERIFIED,
    );
    expect(res.data).toMatchObject({
      status: "active",
      plan: "Plano Básico",
      value: 49.9,
      matchedBy: "verified",
    });
    expect(res.data.recentInvoices[0]).toEqual({
      paymentId: f.INVOICE_ID,
      dueDate: "2026-12-10",
      providerStatus: "pending",
      total: "R$ 49,90",
    });
    expect(res.text).not.toContain("checkout.iugu.com");
    expect(res.text).not.toContain("internal");
    expect(res.data.summary).toMatch(/1 unpaid invoice/);
  });

  it("refuses someone else's subscription and maps a missing one to NOT_FOUND", async () => {
    mockFetch(routes());
    const res = await server.call(
      "iugu_get_subscription",
      { subscription_id: f.SUBSCRIPTION_ID },
      STRANGER,
    );
    expect(res.error.details.reason).toBe("IDENTITY_MISMATCH");
    expect(res.text).not.toContain("Plano");
    mockFetch([
      {
        path: SUB_PATH,
        reply: () => ({ status: 404, body: { errors: "Subscription Not Found" } }),
      },
    ]);
    expect(
      (await server.call("iugu_get_subscription", { subscription_id: f.SUBSCRIPTION_ID }, STAFF))
        .error.code,
    ).toBe("NOT_FOUND");
  });
});

describe("iugu_cancel_subscription", () => {
  const routes = (s = f.subscription(), extra = []) => [
    { path: SUB_PATH, reply: () => s },
    { path: `/v1/customers/${f.CUSTOMER_ID}`, reply: () => f.customer() },
    ...extra,
  ];

  it("suspends by default for the verified owner and mentions invoices still open", async () => {
    const { calls } = mockFetch(
      routes(f.subscription(), [
        {
          method: "POST",
          path: `${SUB_PATH}/suspend`,
          reply: () => f.subscription({ suspended: true }),
        },
      ]),
    );
    const res = await server.call(
      "iugu_cancel_subscription",
      { subscription_id: f.SUBSCRIPTION_ID },
      VERIFIED,
    );
    expect(res.data).toMatchObject({ action: "suspended", status: "suspended" });
    expect(res.data.summary).toMatch(/1 invoice\(s\) issued before are still open/);
    expect(posts(calls).map((c) => `${c.method} ${c.path}`)).toEqual([`POST ${SUB_PATH}/suspend`]);
  });

  it("removes for good only when asked", async () => {
    const { calls } = mockFetch(
      routes(f.subscription(), [
        { method: "DELETE", path: SUB_PATH, reply: () => f.subscription({ recent_invoices: [] }) },
      ]),
    );
    const res = await server.call(
      "iugu_cancel_subscription",
      { subscription_id: f.SUBSCRIPTION_ID, remove_permanently: true },
      STAFF,
    );
    expect(res.data).toMatchObject({ action: "removed", status: "removed" });
    expect(posts(calls).map((c) => c.method)).toEqual(["DELETE"]);
  });

  it("does nothing on an already suspended subscription", async () => {
    const { calls } = mockFetch(routes(f.subscription({ suspended: true })));
    const res = await server.call(
      "iugu_cancel_subscription",
      { subscription_id: f.SUBSCRIPTION_ID },
      VERIFIED,
    );
    expect(res.data.alreadySuspended).toBe(true);
    expect(posts(calls)).toHaveLength(0);
  });

  it("refuses unverified callers and other customers, without writing", async () => {
    const { calls } = mockFetch(
      routes(f.subscription(), [
        { method: "POST", path: `${SUB_PATH}/suspend`, reply: () => f.subscription() },
      ]),
    );
    expect(
      (await server.call("iugu_cancel_subscription", { subscription_id: f.SUBSCRIPTION_ID })).error
        .details.reason,
    ).toBe("IDENTITY_REQUIRED");
    expect(
      (
        await server.call(
          "iugu_cancel_subscription",
          { subscription_id: f.SUBSCRIPTION_ID },
          STRANGER,
        )
      ).error.details.reason,
    ).toBe("IDENTITY_MISMATCH");
    expect(posts(calls)).toHaveLength(0);
  });

  it("reports OUTCOME_UNKNOWN when the suspend call fails with a 5xx, without retrying", async () => {
    const { calls } = mockFetch(
      routes(f.subscription(), [
        { method: "POST", path: `${SUB_PATH}/suspend`, reply: () => ({ status: 500, body: null }) },
      ]),
    );
    const res = await server.call(
      "iugu_cancel_subscription",
      { subscription_id: f.SUBSCRIPTION_ID },
      STAFF,
    );
    expect(res.error.code).toBe("OUTCOME_UNKNOWN");
    expect(posts(calls)).toHaveLength(1);
  });
});
