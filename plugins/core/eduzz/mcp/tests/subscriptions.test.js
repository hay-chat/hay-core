import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch, asVerified, AS_STAFF, ANONYMOUS } = require("./harness");
const { eduzzRoutes, subscription, daysAgo } = require("./fixtures");
const { registerSubscriptionTools } = require("../tools/subscriptions");
const { resetToken, settings } = require("../lib/client");

process.env.EDUZZ_CLIENT_ID = "client-id";
process.env.EDUZZ_CLIENT_SECRET = "client-secret";
settings.retryDelayMs = 0;

const AS_ANA = asVerified("ana@example.com");
const CANCEL_PATH = "/myeduzz/v1/subscriptions/bulk-cancel";
const cancelCalls = (calls) => calls.filter((c) => c.method === "POST" && c.path === CANCEL_PATH);

const SECOND = subscription({
  id: "123457",
  products: [{ id: "48050", title: "Mentoria Premium" }],
  payment: { price: { currency: "BRL", value: 197 }, method: "pix", installments: 1 },
});

let server;
beforeEach(() => {
  resetToken();
  server = createFakeServer();
  registerSubscriptionTools(server);
});

describe("eduzz_get_subscription", () => {
  it("shows the verified buyer's subscription with the next charge and latest invoices", async () => {
    const { calls } = mockFetch(eduzzRoutes());
    const res = await server.call("eduzz_get_subscription", {}, AS_ANA);
    expect(res.isError).toBe(false);
    const [sub] = res.data.subscriptions;
    expect(sub).toMatchObject({
      subscriptionId: "123456",
      products: ["Clube de Leitura"],
      status: "upToDate",
      active: true,
      price: 39.9,
      currency: "BRL",
      every: "month",
      paymentMethod: "Credit card",
      subscriber: { email: "ana@example.com" },
    });
    expect(sub.nextChargeOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(sub.recentInvoices.map((i) => i.invoice)).toEqual(["700002", "700001"]);
    expect(res.data.summary).toContain("Clube de Leitura: Active, payments up to date, BRL 39.90 every month, next charge");
    expect(calls.some((c) => c.path === "/myeduzz/v1/subscriptions/customers/ana%40example.com" || c.path === "/myeduzz/v1/subscriptions/customers/ana@example.com")).toBe(true);
    expect(res.text).not.toContain("987654321");
    expect(res.text).not.toMatch(/"phone"/);
  });

  it("shows when access ends for a cancelled subscription and no next charge", async () => {
    mockFetch(
      eduzzRoutes({
        subscriptions: [
          subscription({
            status: "canceled",
            interruption: { createdAt: daysAgo(2), type: "cancel", removeAccessDate: "2027-01-10T00:00:00.000Z", reason: "Pedido do cliente" },
          }),
        ],
      }),
    );
    const res = await server.call("eduzz_get_subscription", {}, AS_ANA);
    const [sub] = res.data.subscriptions;
    expect(sub).toMatchObject({ active: false, nextChargeOn: null, interruption: { accessEndsOn: "2027-01-10" } });
    expect(res.data.summary).toContain("access until 2027-01-10");
  });

  it("points a late subscription at the change-card email", async () => {
    mockFetch(eduzzRoutes({ subscriptions: [subscription({ status: "late" })] }));
    const res = await server.call("eduzz_get_subscription", {}, AS_ANA);
    expect(res.data.next).toContain("eduzz_send_card_update_email");
  });

  it("says when the buyer has no subscription", async () => {
    mockFetch(eduzzRoutes({ subscriptions: [] }));
    const res = await server.call("eduzz_get_subscription", {}, AS_ANA);
    expect(res.data).toMatchObject({ found: false, subscriptions: [] });
  });

  it("opens a subscription by number for an unverified buyer whose phone matches", async () => {
    mockFetch(eduzzRoutes());
    const res = await server.call(
      "eduzz_get_subscription",
      { subscription_id: "123456", phone: "(11) 98765-4321" },
      ANONYMOUS,
    );
    expect(res.isError).toBe(false);
    expect(res.data.subscriptions[0].subscriptionId).toBe("123456");
  });

  it("refuses an anonymous lookup by email and a mismatching identity", async () => {
    mockFetch(eduzzRoutes());
    const byEmail = await server.call("eduzz_get_subscription", { email: "ana@example.com" }, ANONYMOUS);
    expect(byEmail.error.code).toBe("PRECONDITION");
    const mismatch = await server.call(
      "eduzz_get_subscription",
      { subscription_id: "123456", email: "bruno@example.com" },
      ANONYMOUS,
    );
    expect(mismatch.error).toMatchObject({ code: "PRECONDITION", details: { reason: "IDENTITY_MISMATCH" } });
    expect(mismatch.text).not.toContain("ana@example.com");
  });

  it("requires an email or number from staff, and returns NOT_FOUND for an unknown number", async () => {
    mockFetch(eduzzRoutes());
    const none = await server.call("eduzz_get_subscription", {}, AS_STAFF);
    expect(none.error.code).toBe("BAD_INPUT");
    const missing = await server.call("eduzz_get_subscription", { subscription_id: "999999" }, AS_STAFF);
    expect(missing.error.code).toBe("NOT_FOUND");
  });
});

describe("eduzz_cancel_subscription", () => {
  it("cancels the verified buyer's only active subscription with the reason given", async () => {
    const { calls } = mockFetch(eduzzRoutes());
    const res = await server.call("eduzz_cancel_subscription", { reason: " não estou usando " }, AS_ANA);
    expect(res.isError).toBe(false);
    expect(res.data).toMatchObject({ status: "CANCELLATION_REQUESTED", subscriptionId: "123456" });
    expect(res.data.note).toContain("Nothing was refunded");
    expect(cancelCalls(calls)[0].body).toEqual({ subscriptions: ["123456"], cancelReason: "não estou usando" });
  });

  it("asks which one when the buyer has several, and cancels the one named by product", async () => {
    const routes = eduzzRoutes({ subscriptions: [subscription(), SECOND] });
    const first = mockFetch(routes);
    const asked = await server.call("eduzz_cancel_subscription", {}, AS_ANA);
    expect(asked.error).toMatchObject({ code: "PRECONDITION", details: { reason: "AMBIGUOUS" } });
    expect(asked.error.details.matches).toHaveLength(2);
    expect(cancelCalls(first.calls)).toHaveLength(0);

    const second = mockFetch(routes);
    const done = await server.call("eduzz_cancel_subscription", { product: "mentoria" }, AS_ANA);
    expect(done.isError).toBe(false);
    expect(cancelCalls(second.calls)[0].body.subscriptions).toEqual(["123457"]);
  });

  it("refuses an already cancelled subscription without calling cancel", async () => {
    const { calls } = mockFetch(eduzzRoutes({ subscriptions: [subscription({ status: "canceled" })] }));
    const byEmail = await server.call("eduzz_cancel_subscription", {}, AS_ANA);
    expect(byEmail.error).toMatchObject({ code: "NOT_FOUND", details: { reason: "ALREADY_ENDED" } });
    const byId = await server.call("eduzz_cancel_subscription", { subscription_id: "123456" }, AS_ANA);
    expect(byId.error).toMatchObject({ code: "PRECONDITION", details: { reason: "ALREADY_ENDED" } });
    expect(cancelCalls(calls)).toHaveLength(0);
  });

  it("cancels nothing for an unverified buyer who types the subscriber's email", async () => {
    const { calls } = mockFetch(eduzzRoutes());
    const res = await server.call(
      "eduzz_cancel_subscription",
      { subscription_id: "123456", email: "ana@example.com" },
      ANONYMOUS,
    );
    expect(res.error).toMatchObject({ code: "PRECONDITION", details: { reason: "IDENTITY_REQUIRED" } });
    expect(cancelCalls(calls)).toHaveLength(0);
  });

  it("cancels nothing for another subscriber", async () => {
    const { calls } = mockFetch(eduzzRoutes());
    const res = await server.call(
      "eduzz_cancel_subscription",
      { subscription_id: "123456", email: "bruno@example.com" },
      ANONYMOUS,
    );
    expect(res.error.code).toBe("PRECONDITION");
    expect(cancelCalls(calls)).toHaveLength(0);
  });

  it("relays Eduzz's 422 as PROVIDER_REFUSED", async () => {
    const routes = eduzzRoutes().map((r) =>
      r.path === CANCEL_PATH
        ? { ...r, reply: () => ({ status: 422, body: { message: "Assinatura(s) já cancelada(s) ou não encontrada(s)." } }) }
        : r,
    );
    mockFetch(routes);
    const res = await server.call("eduzz_cancel_subscription", {}, AS_ANA);
    expect(res.error.code).toBe("PROVIDER_REFUSED");
    expect(res.error.message).toContain("eduzz_get_subscription");
  });

  it("reports OUTCOME_UNKNOWN on a 5xx and does not retry the cancel", async () => {
    const routes = eduzzRoutes().map((r) =>
      r.path === CANCEL_PATH ? { ...r, reply: () => ({ status: 504, body: {} }) } : r,
    );
    const { calls } = mockFetch(routes);
    const res = await server.call("eduzz_cancel_subscription", {}, AS_ANA);
    expect(res.error.code).toBe("OUTCOME_UNKNOWN");
    expect(cancelCalls(calls)).toHaveLength(1);
  });
});

describe("eduzz_send_card_update_email", () => {
  it("sends the change-card email for the verified buyer's subscription", async () => {
    const { calls } = mockFetch(eduzzRoutes({ subscriptions: [subscription({ status: "late" })] }));
    const res = await server.call("eduzz_send_card_update_email", {}, AS_ANA);
    expect(res.isError).toBe(false);
    expect(res.data.status).toBe("EMAIL_SENT");
    expect(
      calls.filter((c) => c.method === "PUT" && c.path === "/myeduzz/v1/subscriptions/123456/send-card-change-email"),
    ).toHaveLength(1);
  });

  it("never acts for an unverified buyer, even one who types the subscriber's email", async () => {
    const { calls } = mockFetch(eduzzRoutes());
    for (const args of [{ subscription_id: "123456" }, { subscription_id: "123456", email: "ana@example.com" }]) {
      const res = await server.call("eduzz_send_card_update_email", args, ANONYMOUS);
      expect(res.error).toMatchObject({ code: "PRECONDITION", details: { reason: "IDENTITY_REQUIRED" } });
    }
    expect(calls.filter((c) => c.method === "PUT")).toHaveLength(0);
  });

  it("refuses a verified buyer acting on someone else's subscription by typing its email", async () => {
    const { calls } = mockFetch(eduzzRoutes());
    const res = await server.call(
      "eduzz_send_card_update_email",
      { subscription_id: "123456", email: "ana@example.com" },
      asVerified("bruno@example.com"),
    );
    expect(res.error).toMatchObject({ code: "PRECONDITION", details: { reason: "IDENTITY_MISMATCH" } });
    expect(calls.filter((c) => c.method === "PUT")).toHaveLength(0);
  });

  it("names the missing write scope on 403", async () => {
    const routes = eduzzRoutes().map((r) =>
      r.method === "PUT" ? { ...r, reply: () => ({ status: 403, body: { message: "Permissão insuficiente" } }) } : r,
    );
    mockFetch(routes);
    const res = await server.call("eduzz_send_card_update_email", {}, AS_ANA);
    expect(res.error).toMatchObject({ code: "SCOPE_MISSING", message: expect.stringContaining("myeduzz_subscriptions_write") });
  });
});
