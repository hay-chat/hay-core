import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { NOW, DAY, subscription, TOKEN_ROUTE, subscriptionsRoute } = require("./fixtures");
const { createFakeServer, mockFetch, ANONYMOUS } = require("./harness");
const { registerSubscriptionTools } = require("../tools/subscriptions");
const { resetToken } = require("../lib/client");

let server;
beforeEach(() => {
  resetToken();
  server = createFakeServer();
  registerSubscriptionTools(server);
});

const posts = (calls) => calls.filter((c) => c.method === "POST" && c.path !== "/security/oauth/token");
const CANCELLED = subscription({
  subscriber_code: "OLD00001",
  status: "CANCELLED_BY_CUSTOMER",
  end_accession_date: NOW - 5 * DAY,
  date_next_charge: NOW + 3 * DAY,
  product: { id: 3000002, name: "Mentoria Excel" },
});

const chargesRoute = {
  path: /\/payments\/api\/v1\/subscriptions\/[^/]+\/purchases$/,
  reply: () => [
    { transaction: "HP1", approved_date: NOW - 30 * DAY, status: "APPROVED", price: { value: 49.9, currency_code: "BRL" }, payment_type: "CREDIT_CARD", recurrency_number: 1, under_warranty: false },
    { transaction: "HP2", approved_date: NOW - DAY, status: "APPROVED", price: { value: 49.9, currency_code: "BRL" }, payment_type: "CREDIT_CARD", recurrency_number: 2, under_warranty: true },
  ],
};

describe("hotmart_get_subscriptions", () => {
  it("lists the verified buyer's subscriptions with next charge and recent payments", async () => {
    const { calls } = mockFetch([TOKEN_ROUTE, subscriptionsRoute([subscription(), CANCELLED]), chargesRoute]);
    const res = await server.call("hotmart_get_subscriptions", {});
    const [active, cancelled] = res.data.subscriptions;
    expect(active).toMatchObject({ status: "ACTIVE", price: "BRL 49.90", billing: "monthly", accessEndsOn: null });
    expect(active.nextChargeOn).toBe(new Date(NOW + 10 * DAY).toISOString().slice(0, 10));
    expect(active.recentCharges.map((c) => c.transaction)).toEqual(["HP2", "HP1"]);
    // Seconds-based accession_date is read correctly.
    expect(active.startedOn).toBe(new Date(NOW - 60 * DAY).toISOString().slice(0, 10));
    expect(cancelled).toMatchObject({ nextChargeOn: null, accessEndsOn: new Date(NOW + 3 * DAY).toISOString().slice(0, 10) });
    // Explicit accession_date: Hotmart's default only covers the last 30 days.
    const list = calls.find((c) => c.path === "/payments/api/v1/subscriptions");
    expect(Number(list.query.get("accession_date"))).toBeLessThan(Date.UTC(2012, 0, 1));
    expect(list.query.get("subscriber_email")).toBe("ana@example.com");
  });

  it("refuses an unverified visitor", async () => {
    const { calls } = mockFetch([TOKEN_ROUTE]);
    const res = await server.call("hotmart_get_subscriptions", {}, ANONYMOUS);
    expect(res.error.code).toBe("PRECONDITION");
    expect(calls).toHaveLength(0);
  });
});

describe("hotmart_cancel_subscription", () => {
  const cancelRoute = (reply) => ({ method: "POST", path: /\/subscriptions\/[^/]+\/cancel$/, reply });

  it("cancels the verified buyer's only active subscription", async () => {
    const { calls } = mockFetch([
      TOKEN_ROUTE,
      subscriptionsRoute([subscription(), CANCELLED]),
      cancelRoute(() => ({ status: "INACTIVE", subscriber_code: "ABC12DEF", date_next_charge: "2030-08-24 12:00:00" })),
    ]);
    const res = await server.call("hotmart_cancel_subscription", {});
    expect(res.data).toMatchObject({ subscriberCode: "ABC12DEF", accessUntil: "2030-08-24" });
    expect(res.data.summary).toContain("does not refund");
    const [post] = posts(calls);
    expect(post.path).toBe("/payments/api/v1/subscriptions/ABC12DEF/cancel");
    expect(post.body).toEqual({ send_mail: true });
  });

  it("asks which one when several are active", async () => {
    const { calls } = mockFetch([
      TOKEN_ROUTE,
      subscriptionsRoute([subscription(), subscription({ subscriber_code: "XYZ", product: { name: "Clube do Word" } })]),
    ]);
    const res = await server.call("hotmart_cancel_subscription", {});
    expect(res.error.code).toBe("BAD_INPUT");
    expect(res.error.details.subscriptions).toHaveLength(2);
    expect(posts(calls)).toHaveLength(0);
  });

  it("picks by product name", async () => {
    mockFetch([
      TOKEN_ROUTE,
      subscriptionsRoute([subscription(), subscription({ subscriber_code: "XYZ", product: { name: "Clube do Word" } })]),
      cancelRoute(() => ({ status: "INACTIVE" })),
    ]);
    const res = await server.call("hotmart_cancel_subscription", { product: "word", notify_subscriber: false });
    expect(res.data.subscriberCode).toBe("XYZ");
  });

  it("refuses an already cancelled subscription by code without posting", async () => {
    const { calls } = mockFetch([TOKEN_ROUTE, subscriptionsRoute([CANCELLED]), cancelRoute(() => ({}))]);
    const res = await server.call("hotmart_cancel_subscription", { subscriber_code: "old00001" });
    expect(res.error.details.reason).toBe("ALREADY_CANCELLED");
    expect(posts(calls)).toHaveLength(0);
  });

  it("lets an unverified shopper cancel with a transaction code and matching email", async () => {
    const { calls } = mockFetch([TOKEN_ROUTE, subscriptionsRoute([subscription()]), cancelRoute(() => ({ status: "INACTIVE" }))]);
    const res = await server.call(
      "hotmart_cancel_subscription",
      { transaction: "HP16616613605324", email: "ana@example.com" },
      ANONYMOUS,
    );
    expect(res.data.subscriberCode).toBe("ABC12DEF");
    expect(posts(calls)).toHaveLength(1);
  });

  it("refuses an unverified shopper whose email does not match", async () => {
    const { calls } = mockFetch([TOKEN_ROUTE, subscriptionsRoute([subscription()]), cancelRoute(() => ({}))]);
    const res = await server.call(
      "hotmart_cancel_subscription",
      { subscriber_code: "ABC12DEF", email: "eve@example.com" },
      ANONYMOUS,
    );
    expect(res.error.code).toBe("PRECONDITION");
    expect(posts(calls)).toHaveLength(0);
  });

  it("refuses an unverified shopper with no code", async () => {
    const { calls } = mockFetch([TOKEN_ROUTE]);
    const res = await server.call("hotmart_cancel_subscription", { email: "ana@example.com" }, ANONYMOUS);
    expect(res.error.code).toBe("PRECONDITION");
    expect(calls).toHaveLength(0);
  });

  it("returns NOT_FOUND for an unknown subscriber code", async () => {
    mockFetch([TOKEN_ROUTE, subscriptionsRoute([])]);
    const res = await server.call("hotmart_cancel_subscription", { subscriber_code: "NOPE" });
    expect(res.error.code).toBe("NOT_FOUND");
  });

  it("translates Hotmart's cannot-cancel refusal", async () => {
    mockFetch([
      TOKEN_ROUTE,
      subscriptionsRoute([subscription()]),
      cancelRoute(() => ({ status: 400, body: { error: "it_can_not_cancel_subscription_status", error_description: "x" } })),
    ]);
    const res = await server.call("hotmart_cancel_subscription", {});
    expect(res.error.details.reason).toBe("CANNOT_CANCEL");
  });
});

describe("hotmart_reactivate_subscription", () => {
  const reactivateRoute = (reply) => ({ method: "POST", path: /\/subscriptions\/[^/]+\/reactivate$/, reply });

  it("asks Hotmart to reactivate the cancelled subscription, without charging by default", async () => {
    const { calls } = mockFetch([
      TOKEN_ROUTE,
      subscriptionsRoute([subscription(), CANCELLED]),
      reactivateRoute(() => ({ status: "INACTIVE", subscriber_code: "OLD00001" })),
    ]);
    const res = await server.call("hotmart_reactivate_subscription", {});
    expect(res.data).toMatchObject({ subscriberCode: "OLD00001", reactivationRequested: true, chargeOnAccept: false });
    expect(res.data.summary).toContain("3 days");
    expect(posts(calls)[0].body).toEqual({ charge: false });
  });

  it("refuses an active subscription without posting", async () => {
    const { calls } = mockFetch([TOKEN_ROUTE, subscriptionsRoute([subscription()]), reactivateRoute(() => ({}))]);
    const res = await server.call("hotmart_reactivate_subscription", { subscriber_code: "ABC12DEF" });
    expect(res.error.details.reason).toBe("NOT_CANCELLED");
    expect(posts(calls)).toHaveLength(0);
  });

  it("translates Hotmart's cannot-reactivate refusal", async () => {
    mockFetch([
      TOKEN_ROUTE,
      subscriptionsRoute([CANCELLED]),
      reactivateRoute(() => ({ status: 400, body: { error: "it_can_not_reactivate_subscription", error_description: "x" } })),
    ]);
    const res = await server.call("hotmart_reactivate_subscription", { charge_now: true });
    expect(res.error.details.reason).toBe("CANNOT_REACTIVATE");
  });
});
