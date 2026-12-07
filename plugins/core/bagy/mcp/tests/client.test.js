import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { P, useEnv } = require("./fixtures");
const { mockFetch } = require("./harness");
const { bagyApi, bagyList, parseBagyDate } = require("../lib/client");

beforeEach(() => useEnv());

describe("Bagy client", () => {
  it("sends the token as the access_token query parameter, with a timeout", async () => {
    const { calls } = mockFetch([{ method: "GET", path: `${P}/info`, reply: () => ({ id: "1" }) }]);
    await bagyApi("GET", "/info");
    expect(calls[0].url.origin).toBe("https://loja.test");
    expect(calls[0].query.get("access_token")).toBe("token-1");
    expect(calls[0].init.signal).toBeInstanceOf(AbortSignal);
  });

  it("never renews the token itself: a 401 is AUTH_FAILED and nothing is replayed", async () => {
    const { calls } = mockFetch([
      {
        method: "PUT",
        path: `${P}/orders/cancel/1`,
        reply: () => ({ status: 401, body: { code: 401, name: "Invalid access token" } }),
      },
    ]);
    const err = await bagyApi("PUT", "/orders/cancel/1").catch((e) => e);
    expect(err.code).toBe("AUTH_FAILED");
    expect(err.message).toMatch(/reconnect Bagy/);
    expect(calls).toHaveLength(1);
  });

  it("never replays a write after a 5xx or a timeout", async () => {
    const { calls } = mockFetch([
      { method: "PUT", path: `${P}/orders/cancel/1`, reply: () => ({ status: 500, body: {} }) },
    ]);
    await expect(bagyApi("PUT", "/orders/cancel/1")).rejects.toMatchObject({
      code: "OUTCOME_UNKNOWN",
    });
    expect(calls).toHaveLength(1);

    let n = 0;
    global.fetch = async () => {
      n += 1;
      throw new Error("The operation was aborted due to timeout");
    };
    await expect(bagyApi("PUT", "/orders/cancel/1")).rejects.toMatchObject({
      code: "OUTCOME_UNKNOWN",
    });
    expect(n).toBe(1);
  });

  it("retries a GET on a 5xx, and any method on a 429", async () => {
    let gets = 0;
    let puts = 0;
    mockFetch([
      {
        method: "GET",
        path: `${P}/info`,
        reply: () => (++gets < 2 ? { status: 503, body: {} } : { id: "1" }),
      },
      {
        method: "PUT",
        path: `${P}/orders/cancel/1`,
        reply: () =>
          ++puts < 2
            ? { status: 429, body: {}, headers: { "Retry-After": "0.001" } }
            : { message: "Saved" },
      },
    ]);
    await expect(bagyApi("GET", "/info")).resolves.toEqual({ id: "1" });
    await expect(bagyApi("PUT", "/orders/cancel/1")).resolves.toEqual({ message: "Saved" });
    expect([gets, puts]).toEqual([2, 2]);
  });

  it("maps a lasting 429 to RATE_LIMITED", async () => {
    mockFetch([
      {
        method: "GET",
        path: `${P}/info`,
        reply: () => ({ status: 429, body: {}, headers: { "Retry-After": "0.001" } }),
      },
    ]);
    await expect(bagyApi("GET", "/info")).rejects.toMatchObject({ code: "RATE_LIMITED" });
  });

  it("keeps the provider's message but never the echoed URL or token", async () => {
    mockFetch([
      {
        method: "GET",
        path: `${P}/orders/9/complete`,
        reply: () => ({
          status: 400,
          body: {
            code: 400,
            url: "/web_api/orders/9/complete?access_token=token-1",
            name: "Bad Request",
            causes: ["Invalid parameter access_token=token-1"],
          },
        }),
      },
    ]);
    const err = await bagyApi("GET", "/orders/9/complete").catch((e) => e);
    expect(err.code).toBe("BAD_INPUT");
    expect(err.message).toMatch(/Bad Request/);
    expect(err.message).not.toMatch(/token-1/);
  });

  it("reads a list 404 as an empty page and unwraps rows", async () => {
    mockFetch([
      { method: "GET", path: `${P}/customers`, reply: () => ({ status: 404, body: {} }) },
      {
        method: "GET",
        path: `${P}/orders`,
        reply: () => ({ paging: { total: 7 }, Orders: [{ Order: { id: "5" } }] }),
      },
    ]);
    expect(await bagyList("/customers", "Customers", "Customer")).toEqual({ items: [], total: 0 });
    expect(await bagyList("/orders", "Orders", "Order")).toEqual({
      items: [{ id: "5" }],
      total: 7,
    });
  });

  it("refuses to run without an API address or token", async () => {
    useEnv({ BAGY_ACCESS_TOKEN: "" });
    await expect(bagyApi("GET", "/info")).rejects.toMatchObject({ code: "INTERNAL" });
  });

  it("reads Bagy dates as Brasília time and empty dates as null", () => {
    expect(parseBagyDate("2026-12-07 14:58:21")).toBe(Date.parse("2026-12-07T17:58:21Z"));
    expect(parseBagyDate("0000-00-00")).toBeNull();
    expect(parseBagyDate("")).toBeNull();
  });
});
