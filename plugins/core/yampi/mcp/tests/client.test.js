import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { BASE } = require("./fixtures");
const { mockFetch } = require("./harness");
const { yampiApi, yampiList, unwrap, rel, YampiApiError } = require("../lib/client");

describe("yampiApi", () => {
  it("sends both credential headers to the store alias path", async () => {
    const { calls } = mockFetch([
      { method: "GET", path: `${BASE}/orders`, reply: () => ({ data: [] }) },
    ]);
    await yampiApi("GET", "/orders", {
      query: { include: ["items", "customer"], number: "1042", skip: undefined },
      fresh: true,
    });
    expect(calls[0].url.origin).toBe("https://api.dooki.com.br");
    expect(calls[0].path).toBe("/v2/loja-teste/orders");
    expect(calls[0].init.headers["User-Token"]).toBe("tok");
    expect(calls[0].init.headers["User-Secret-Key"]).toBe("secret");
    expect(calls[0].query.get("include")).toBe("items,customer");
    expect(calls[0].query.get("skipCache")).toBe("true");
    expect(calls[0].query.has("skip")).toBe(false);
  });

  it("maps 401 to AUTH_FAILED with what to do", async () => {
    mockFetch([
      {
        method: "GET",
        path: `${BASE}/orders`,
        reply: () => ({ status: 401, body: { message: "Unauthorized" } }),
      },
    ]);
    const err = await yampiApi("GET", "/orders").catch((e) => e);
    expect(err).toBeInstanceOf(YampiApiError);
    expect(err.code).toBe("AUTH_FAILED");
    expect(err.message).toMatch(/Credenciais de API/);
  });

  it("maps 404 to NOT_FOUND and surfaces the API message", async () => {
    mockFetch([
      {
        method: "GET",
        path: `${BASE}/orders/1`,
        reply: () => ({ status: 404, body: { message: "Resource not found.", status_code: 404 } }),
      },
    ]);
    const err = await yampiApi("GET", "/orders/1").catch((e) => e);
    expect(err.code).toBe("NOT_FOUND");
    expect(err.message).toMatch(/Resource not found/);
  });

  it("retries a 429 and reports RATE_LIMITED when it persists", async () => {
    const { calls } = mockFetch([
      {
        method: "GET",
        path: `${BASE}/orders`,
        reply: () => ({ status: 429, body: { message: "Too Many Requests" } }),
      },
    ]);
    const err = await yampiApi("GET", "/orders").catch((e) => e);
    expect(err.code).toBe("RATE_LIMITED");
    expect(err.retryable).toBe(true);
    expect(calls).toHaveLength(4);
  });

  it("retries a 429 on a write (never processed)", async () => {
    let n = 0;
    const { calls } = mockFetch([
      {
        method: "PUT",
        path: `${BASE}/orders/1`,
        reply: () => (++n < 2 ? { status: 429, body: {} } : { data: { id: 1 } }),
      },
    ]);
    const res = await yampiApi("PUT", "/orders/1", { body: { status_id: 8 } });
    expect(unwrap(res)).toEqual({ id: 1 });
    expect(calls).toHaveLength(2);
  });

  it("retries a GET on a 5xx", async () => {
    let n = 0;
    mockFetch([
      {
        method: "GET",
        path: `${BASE}/orders`,
        reply: () => (++n < 2 ? { status: 503, body: {} } : { data: [{ id: 1 }] }),
      },
    ]);
    const { items } = await yampiList("/orders");
    expect(items).toEqual([{ id: 1 }]);
  });

  it("never replays a write after a 5xx: OUTCOME_UNKNOWN", async () => {
    const { calls } = mockFetch([
      {
        method: "PUT",
        path: `${BASE}/orders/1`,
        reply: () => ({ status: 500, body: { message: "boom" } }),
      },
    ]);
    const err = await yampiApi("PUT", "/orders/1", { body: {} }).catch((e) => e);
    expect(err.code).toBe("OUTCOME_UNKNOWN");
    expect(calls).toHaveLength(1);
  });

  it("never replays a write whose fetch failed", async () => {
    let n = 0;
    global.fetch = async () => {
      n += 1;
      throw new Error("socket hang up");
    };
    const err = await yampiApi("POST", "/orders/1/comments", { body: {} }).catch((e) => e);
    expect(err.code).toBe("OUTCOME_UNKNOWN");
    expect(err.message).toMatch(/yampi_get_order/);
    expect(n).toBe(1);
  });

  it("refuses to run without credentials", async () => {
    const saved = process.env.YAMPI_USER_SECRET_KEY;
    delete process.env.YAMPI_USER_SECRET_KEY;
    try {
      const err = await yampiApi("GET", "/orders").catch((e) => e);
      expect(err.code).toBe("INTERNAL");
    } finally {
      process.env.YAMPI_USER_SECRET_KEY = saved;
    }
  });
});

describe("response shapes", () => {
  it("unwraps a single resource given as an object or a one-element array", () => {
    expect(unwrap({ data: { id: 1 } })).toEqual({ id: 1 });
    expect(unwrap({ data: [{ id: 2 }] })).toEqual({ id: 2 });
    expect(unwrap(null)).toBeNull();
  });

  it("reads includes nested as { data }", () => {
    expect(rel({ data: [1] }, [])).toEqual([1]);
    expect(rel(undefined, [])).toEqual([]);
    expect(rel({ data: null }, [])).toEqual([]);
  });

  it("reads pagination totals from meta", async () => {
    mockFetch([
      {
        method: "GET",
        path: `${BASE}/orders`,
        reply: () => ({ data: [{ id: 1 }], meta: { pagination: { total: 31, total_pages: 4 } } }),
      },
    ]);
    expect(await yampiList("/orders")).toEqual({ items: [{ id: 1 }], total: 31, totalPages: 4 });
  });
});
