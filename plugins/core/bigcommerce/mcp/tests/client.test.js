import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { BASE } = require("./fixtures");
const { mockFetch } = require("./harness");
const { bcApi, bcListV2, bcListV3, BigCommerceApiError } = require("../lib/client");

describe("bcApi", () => {
  it("calls the fixed host with the store hash in the path and the X-Auth-Token header", async () => {
    const { calls } = mockFetch([
      { method: "GET", path: `${BASE}/v3/customers`, reply: () => ({ data: [] }) },
    ]);
    await bcApi("GET", "/v3/customers", {
      query: { "email:in": "a@b.co", include: ["x", "y"], skip: undefined },
    });
    expect(calls[0].url.origin).toBe("https://api.bigcommerce.com");
    expect(calls[0].path).toBe("/stores/abc123xyz0/v3/customers");
    expect(calls[0].init.headers["X-Auth-Token"]).toBe("tok");
    expect(calls[0].query.get("email:in")).toBe("a@b.co");
    expect(calls[0].query.get("include")).toBe("x,y");
    expect(calls[0].query.has("skip")).toBe(false);
  });

  it("refuses a store hash that is not a plain hash, before any request", async () => {
    const saved = process.env.BIGCOMMERCE_STORE_HASH;
    const { calls } = mockFetch([]);
    try {
      for (const bad of ["abc/../x", "evil.com", "ABC 123", "a?b=1"]) {
        process.env.BIGCOMMERCE_STORE_HASH = bad;
        const err = await bcApi("GET", "/v2/store").catch((e) => e);
        expect(err.code).toBe("INTERNAL");
      }
      expect(calls).toHaveLength(0);
    } finally {
      process.env.BIGCOMMERCE_STORE_HASH = saved;
    }
  });

  it("refuses an unversioned path", async () => {
    const err = await bcApi("GET", "/../other").catch((e) => e);
    expect(err.code).toBe("INTERNAL");
  });

  it("refuses to run without credentials", async () => {
    const saved = process.env.BIGCOMMERCE_ACCESS_TOKEN;
    delete process.env.BIGCOMMERCE_ACCESS_TOKEN;
    try {
      const err = await bcApi("GET", "/v2/store").catch((e) => e);
      expect(err.code).toBe("INTERNAL");
    } finally {
      process.env.BIGCOMMERCE_ACCESS_TOKEN = saved;
    }
  });

  it("maps 401 to AUTH_FAILED with what to do", async () => {
    mockFetch([
      { method: "GET", path: `${BASE}/v2/store`, reply: () => ({ status: 401, body: {} }) },
    ]);
    const err = await bcApi("GET", "/v2/store").catch((e) => e);
    expect(err).toBeInstanceOf(BigCommerceApiError);
    expect(err.code).toBe("AUTH_FAILED");
    expect(err.message).toMatch(/access token was rejected/);
  });

  it("maps 403 to SCOPE_MISSING", async () => {
    mockFetch([
      { method: "GET", path: `${BASE}/v2/orders`, reply: () => ({ status: 403, body: {} }) },
    ]);
    const err = await bcApi("GET", "/v2/orders").catch((e) => e);
    expect(err.code).toBe("SCOPE_MISSING");
  });

  it("surfaces V2 and V3 error messages", async () => {
    mockFetch([
      {
        method: "PUT",
        path: `${BASE}/v2/orders/1`,
        reply: () => ({
          status: 400,
          body: [{ status: 400, message: "The field 'status_id' is invalid." }],
        }),
      },
      {
        method: "POST",
        path: `${BASE}/v3/orders/1/payment_actions/refunds`,
        reply: () => ({
          status: 422,
          body: { status: 422, title: "Refund amount exceeds", errors: {} },
        }),
      },
    ]);
    const v2 = await bcApi("PUT", "/v2/orders/1", { body: {} }).catch((e) => e);
    expect(v2.code).toBe("BAD_INPUT");
    expect(v2.message).toMatch(/status_id' is invalid/);
    const v3 = await bcApi("POST", "/v3/orders/1/payment_actions/refunds", { body: {} }).catch(
      (e) => e,
    );
    expect(v3.message).toMatch(/Refund amount exceeds/);
  });

  it("waits for X-Rate-Limit-Time-Reset-Ms on 429 and retries, also for writes", async () => {
    let n = 0;
    const { calls } = mockFetch([
      {
        method: "PUT",
        path: `${BASE}/v2/orders/1`,
        reply: () =>
          ++n < 2
            ? { status: 429, body: {}, headers: { "X-Rate-Limit-Time-Reset-Ms": "1" } }
            : { id: 1 },
      },
    ]);
    expect(await bcApi("PUT", "/v2/orders/1", { body: {} })).toEqual({ id: 1 });
    expect(calls).toHaveLength(2);
  });

  it("reports RATE_LIMITED when 429 persists", async () => {
    const { calls } = mockFetch([
      { method: "GET", path: `${BASE}/v2/orders`, reply: () => ({ status: 429, body: {} }) },
    ]);
    const err = await bcApi("GET", "/v2/orders").catch((e) => e);
    expect(err.code).toBe("RATE_LIMITED");
    expect(err.retryable).toBe(true);
    expect(calls).toHaveLength(4);
  });

  it("retries a GET on a 5xx", async () => {
    let n = 0;
    mockFetch([
      {
        method: "GET",
        path: `${BASE}/v2/orders`,
        reply: () => (++n < 2 ? { status: 503, body: {} } : [{ id: 1 }]),
      },
    ]);
    expect(await bcListV2("/v2/orders")).toEqual([{ id: 1 }]);
  });

  it("never replays a write after a 5xx: OUTCOME_UNKNOWN", async () => {
    const { calls } = mockFetch([
      {
        method: "POST",
        path: `${BASE}/v3/orders/1/payment_actions/refunds`,
        reply: () => ({ status: 500, body: {} }),
      },
    ]);
    const err = await bcApi("POST", "/v3/orders/1/payment_actions/refunds", { body: {} }).catch(
      (e) => e,
    );
    expect(err.code).toBe("OUTCOME_UNKNOWN");
    expect(err.message).toMatch(/bigcommerce_get_order/);
    expect(calls).toHaveLength(1);
  });

  it("replays a POST marked idempotent (refund quote) after a 5xx", async () => {
    let n = 0;
    mockFetch([
      {
        method: "POST",
        path: `${BASE}/v3/orders/1/payment_actions/refund_quotes`,
        reply: () => (++n < 2 ? { status: 502, body: {} } : { data: { total_refund_amount: 1 } }),
      },
    ]);
    const res = await bcApi("POST", "/v3/orders/1/payment_actions/refund_quotes", {
      body: {},
      idempotent: true,
    });
    expect(res.data.total_refund_amount).toBe(1);
  });

  it("never replays a write whose fetch failed", async () => {
    let n = 0;
    global.fetch = async () => {
      n += 1;
      throw new Error("socket hang up");
    };
    const err = await bcApi("PUT", "/v2/orders/1", { body: {} }).catch((e) => e);
    expect(err.code).toBe("OUTCOME_UNKNOWN");
    expect(n).toBe(1);
  });

  it("reads V2 204 as an empty list and V3 pagination totals", async () => {
    mockFetch([
      { method: "GET", path: `${BASE}/v2/orders`, reply: () => ({ status: 204, body: null }) },
      {
        method: "GET",
        path: `${BASE}/v3/customers`,
        reply: () => ({ data: [{ id: 1 }], meta: { pagination: { total: 31 } } }),
      },
    ]);
    expect(await bcListV2("/v2/orders")).toEqual([]);
    expect(await bcListV3("/v3/customers")).toEqual({ items: [{ id: 1 }], total: 31 });
  });
});
