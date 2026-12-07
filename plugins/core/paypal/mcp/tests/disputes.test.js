/**
 * paypal_get_dispute against a mocked API.
 */
import { createRequire } from "node:module";
import { describe, it, expect, beforeEach } from "vitest";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch } = require("./harness");
const { registerDisputeTools } = require("../tools/disputes");
const { resetTokenCache } = require("../lib/client");
const F = require("./fixtures");

let server;

beforeEach(() => {
  process.env.PAYPAL_CLIENT_ID = "client-id-test";
  process.env.PAYPAL_CLIENT_SECRET = "client-secret-test";
  process.env.PAYPAL_SANDBOX = "false";
  resetTokenCache();
  server = createFakeServer();
  registerDisputeTools(server);
});

describe("paypal_get_dispute", () => {
  it("reads one dispute by id with a status note and no buyer details", async () => {
    mockFetch([{ path: "/v1/customer/disputes/PP-D-27803", reply: () => F.dispute() }]);
    const res = await server.call("paypal_get_dispute", { dispute_id: "pp-d-27803" });
    expect(res.data.disputes[0]).toMatchObject({
      disputeId: "PP-D-27803",
      status: "WAITING_FOR_SELLER_RESPONSE",
      reason: "item or service not received",
      stage: "INQUIRY",
      amount: 100,
      currency: "USD",
      transactionIds: [F.CAPTURE_ID],
    });
    expect(res.data.disputes[0].note).toMatch(/2026-12-10/);
    expect(res.text).not.toContain("\"Ana\"");
  });

  it("lists the disputes on a payment", async () => {
    const { apiCalls } = mockFetch([
      { path: "/v1/customer/disputes", reply: () => ({ items: [{ dispute_id: "PP-D-27803", status: "RESOLVED" }] }) },
      {
        path: "/v1/customer/disputes/PP-D-27803",
        reply: () => F.dispute({ status: "RESOLVED", dispute_outcome: { outcome_code: "RESOLVED_BUYER_FAVOUR", amount_refunded: { currency_code: "USD", value: "100.00" } } }),
      },
    ]);
    const res = await server.call("paypal_get_dispute", { payment_id: F.CAPTURE_ID });
    expect(apiCalls()[0].query.get("disputed_transaction_id")).toBe(F.CAPTURE_ID);
    expect(res.data.disputes[0]).toMatchObject({ outcome: "resolved buyer favour", refundedInDispute: 100 });
  });

  it("says when a payment has no dispute", async () => {
    mockFetch([{ path: "/v1/customer/disputes", reply: () => ({ items: [] }) }]);
    const res = await server.call("paypal_get_dispute", { payment_id: F.CAPTURE_ID });
    expect(res.data.found).toBe(false);
  });

  it("is NOT_FOUND for an unknown dispute id", async () => {
    mockFetch([]);
    const res = await server.call("paypal_get_dispute", { dispute_id: "PP-D-1" });
    expect(res.error.code).toBe("NOT_FOUND");
  });

  it("is SCOPE_MISSING when the app lacks the disputes feature", async () => {
    mockFetch([{ path: "/v1/customer/disputes", reply: () => ({ status: 403, body: { name: "NOT_AUTHORIZED" } }) }]);
    const res = await server.call("paypal_get_dispute", { payment_id: F.CAPTURE_ID });
    expect(res.error.code).toBe("SCOPE_MISSING");
  });

  it("asks for an id", async () => {
    mockFetch([]);
    const res = await server.call("paypal_get_dispute", {});
    expect(res.error.code).toBe("BAD_INPUT");
  });
});
