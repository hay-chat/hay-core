/**
 * appmax_find_subscriptions against a mocked API: only the verified customer's
 * own subscriptions, staff search, and error mapping.
 */
import { createRequire } from "node:module";
import { describe, it, expect, beforeEach, afterEach } from "vitest";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch } = require("./harness");
const { registerSubscriptionTools } = require("../tools/subscriptions");
const client = require("../lib/client");
const { verified, staff, anonymous, tokenRoute, subscription } = require("./fixtures");

let server;
let savedEnv;

beforeEach(() => {
  savedEnv = { ...process.env };
  process.env.APPMAX_CLIENT_ID = "cid";
  process.env.APPMAX_CLIENT_SECRET = "csecret";
  client.settings.retryDelayMs = 0;
  client.resetToken();
  server = createFakeServer();
  registerSubscriptionTools(server);
});

afterEach(() => {
  process.env = savedEnv;
});

function routes(list, pagination = { total: list.length, per_page: 10, current_page: 1, last_page: 1 }) {
  return mockFetch([
    tokenRoute,
    { path: "/v1/subscriptions", reply: () => ({ data: { subscriptions: list, pagination } }) },
  ]);
}

describe("appmax_find_subscriptions", () => {
  it("returns the verified customer's subscriptions with their charges' order numbers", async () => {
    const { calls } = routes([subscription()]);
    const res = await server.call("appmax_find_subscriptions", {}, verified("ana@example.com"));
    expect(res.isError).toBe(false);
    expect(calls.find((c) => c.path === "/v1/subscriptions").query.get("email")).toBe("ana@example.com");
    expect(res.data.found).toBe(true);
    expect(res.data.subscriptions[0]).toMatchObject({
      subscriptionId: 10,
      status: "ACTIVE",
      value: 199.9,
      nextChargeAt: "15/12/2026",
      card: { brand: "visa", last4: "1234" },
      charges: [
        { cycle: 1, orderId: 12346, status: "paid" },
        { cycle: 2, orderId: 12400, status: "paid" },
      ],
    });
    expect(res.text).not.toContain("19100000000");
    expect(res.text).not.toContain("São Bento");
  });

  it("refuses a caller nobody verified", async () => {
    const { calls } = routes([subscription()]);
    const res = await server.call("appmax_find_subscriptions", { email: "ana@example.com" }, anonymous);
    expect(res.error.code).toBe("PRECONDITION");
    expect(calls).toHaveLength(0);
  });

  it("refuses a verified customer asking for someone else's email", async () => {
    const res = await server.call(
      "appmax_find_subscriptions",
      { email: "bruno@example.com" },
      verified("ana@example.com"),
    );
    expect(res.error.code).toBe("PRECONDITION");
  });

  it("drops a document hit that belongs to someone else", async () => {
    routes([subscription({ customer: { email: "bruno@example.com", phone: "21999990000" } })]);
    const res = await server.call(
      "appmax_find_subscriptions",
      { document: "191.000.000-00" },
      verified("ana@example.com"),
    );
    expect(res.data.found).toBe(false);
    expect(res.text).not.toContain("bruno");
  });

  it("lets staff search by CPF and status", async () => {
    const { calls } = routes([subscription()], { total: 12, per_page: 10, current_page: 1, last_page: 2 });
    const res = await server.call(
      "appmax_find_subscriptions",
      { document: "191.000.000-00", status: "active" },
      staff,
    );
    const q = calls.find((c) => c.path === "/v1/subscriptions").query;
    expect(q.get("document")).toBe("19100000000");
    expect(q.get("status")).toBe("ACTIVE");
    expect(q.get("email")).toBeNull();
    expect(res.data.more).toBeTruthy();
  });

  it("rejects a bad status or document", async () => {
    expect((await server.call("appmax_find_subscriptions", { status: "LIVE" }, staff)).error.code).toBe("BAD_INPUT");
    expect((await server.call("appmax_find_subscriptions", { document: "123" }, staff)).error.code).toBe("BAD_INPUT");
  });

  it("answers found=false when there is none", async () => {
    routes([]);
    const res = await server.call("appmax_find_subscriptions", {}, verified("ana@example.com"));
    expect(res.data.found).toBe(false);
  });

  it("maps a 422 to BAD_INPUT and a 500 to PROVIDER_DOWN", async () => {
    mockFetch([
      tokenRoute,
      {
        path: "/v1/subscriptions",
        reply: () => ({ status: 422, body: { errors: { message: { email: ["The email must be a valid email address."] } } } }),
      },
    ]);
    const bad = await server.call("appmax_find_subscriptions", {}, verified("ana@example.com"));
    expect(bad.error.code).toBe("BAD_INPUT");
    expect(bad.error.message).toContain("valid email");

    client.resetToken();
    mockFetch([tokenRoute, { path: "/v1/subscriptions", reply: () => ({ status: 500, body: {} }) }]);
    const down = await server.call("appmax_find_subscriptions", {}, verified("ana@example.com"));
    expect(down.error.code).toBe("PROVIDER_DOWN");
  });

  it("maps rejected credentials to AUTH_FAILED", async () => {
    mockFetch([{ method: "POST", path: "/oauth2/token", reply: () => ({ status: 401, body: {} }) }]);
    const res = await server.call("appmax_find_subscriptions", {}, verified("ana@example.com"));
    expect(res.error.code).toBe("AUTH_FAILED");
  });
});
