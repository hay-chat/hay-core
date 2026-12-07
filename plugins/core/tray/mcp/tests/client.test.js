import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { P, useEnv } = require("./fixtures");
const { mockFetch } = require("./harness");
const { trayApi, trayList, parseTrayDate, formBody } = require("../lib/client");

beforeEach(() => useEnv());

describe("Tray client", () => {
  it("sends the token as the access_token query parameter", async () => {
    const { calls } = mockFetch([{ method: "GET", path: `${P}/info`, reply: () => ({ id: "1" }) }]);
    await trayApi("GET", "/info");
    expect(calls[0].url.origin).toBe("https://loja.test");
    expect(calls[0].query.get("access_token")).toBe("token-1");
  });

  it("never renews the token itself: a 401 is AUTH_FAILED and nothing is replayed", async () => {
    const { calls } = mockFetch([
      { method: "PUT", path: `${P}/orders/1`, reply: () => ({ status: 401, body: { code: 401 } }) },
    ]);
    await expect(
      trayApi("PUT", "/orders/1", { body: { Order: { store_note: "x" } } }),
    ).rejects.toMatchObject({ code: "AUTH_FAILED" });
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([`PUT ${P}/orders/1`]);
  });

  it("sends writes form-encoded with Tray's [\"Order\"][\"field\"] keys", async () => {
    const { calls } = mockFetch([
      { method: "PUT", path: `${P}/orders/1`, reply: () => ({ message: "Saved" }) },
    ]);
    await trayApi("PUT", "/orders/1", { body: { Order: { status_id: "16", store_note: "a & b" } } });
    expect(calls[0].init.headers["Content-Type"]).toBe("application/x-www-form-urlencoded");
    expect(calls[0].init.body).toBe('["Order"]["status_id"]=16&["Order"]["store_note"]=a%20%26%20b');
    expect(formBody({ Order: { status_id: 2 } })).toBe('["Order"]["status_id"]=2');
  });

  it("keeps the provider's message but never the echoed URL, token or a raw body", async () => {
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
      {
        method: "GET",
        path: `${P}/orders/8/complete`,
        // Only the echoed URL: no message to keep, and the raw body is not passed on.
        reply: () => ({ status: 400, body: { url: "/web_api/orders/8?access_token=token-1" } }),
      },
    ]);
    const err = await trayApi("GET", "/orders/9/complete").catch((e) => e);
    expect(err.code).toBe("BAD_INPUT");
    expect(err.message).toMatch(/Bad Request/);
    expect(err.message).not.toMatch(/token-1/);
    const bare = await trayApi("GET", "/orders/8/complete").catch((e) => e);
    expect(bare.message).not.toMatch(/token-1/);
  });

  it("never replays a write after a 5xx", async () => {
    const { calls } = mockFetch([
      { method: "PUT", path: `${P}/orders/cancel/1`, reply: () => ({ status: 500, body: {} }) },
    ]);
    await expect(trayApi("PUT", "/orders/cancel/1")).rejects.toMatchObject({
      code: "OUTCOME_UNKNOWN",
    });
    expect(calls).toHaveLength(1);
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
    expect(await trayList("/customers", "Customers", "Customer")).toEqual({ items: [], total: 0 });
    expect(await trayList("/orders", "Orders", "Order")).toEqual({
      items: [{ id: "5" }],
      total: 7,
    });
  });

  it("reads Tray dates as Brasília time and empty dates as null", () => {
    expect(parseTrayDate("2026-12-07 14:58:21")).toBe(Date.parse("2026-12-07T17:58:21Z"));
    expect(parseTrayDate("0000-00-00")).toBeNull();
    expect(parseTrayDate("")).toBeNull();
  });
});
