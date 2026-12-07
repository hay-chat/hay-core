import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { P, useEnv } = require("./fixtures");
const { mockFetch } = require("./harness");
const { trayApi, trayList, parseTrayDate } = require("../lib/client");

beforeEach(() => useEnv());

const REFRESHED = {
  message: "Refreshed tokens",
  code: "200",
  access_token: "token-2",
  refresh_token: "refresh-2",
  date_expiration_access_token: "2999-01-01 12:00:00",
  date_expiration_refresh_token: "2999-02-01 12:00:00",
};

describe("Tray client", () => {
  it("sends the token as the access_token query parameter", async () => {
    const { calls } = mockFetch([{ method: "GET", path: `${P}/info`, reply: () => ({ id: "1" }) }]);
    await trayApi("GET", "/info");
    expect(calls[0].url.origin).toBe("https://loja.test");
    expect(calls[0].query.get("access_token")).toBe("token-1");
  });

  it("refreshes before a request when the token has expired", async () => {
    useEnv({ TRAY_ACCESS_EXPIRES_AT: "2000-01-01T00:00:00Z" });
    const { calls } = mockFetch([
      { method: "GET", path: `${P}/auth`, reply: () => REFRESHED },
      { method: "GET", path: `${P}/info`, reply: () => ({ id: "1" }) },
    ]);
    await trayApi("GET", "/info");
    expect(calls[0].query.get("refresh_token")).toBe("refresh-1");
    expect(calls[1].query.get("access_token")).toBe("token-2");
    // The new refresh token is used next time.
    useEnv({ TRAY_ACCESS_EXPIRES_AT: "2000-01-01T00:00:00Z" });
  });

  it("renews once on a 401 and replays the request, even a write", async () => {
    let first = true;
    const { calls } = mockFetch([
      {
        method: "PUT",
        path: `${P}/orders/1`,
        reply: () => {
          if (first) {
            first = false;
            return { status: 401, body: { code: 401 } };
          }
          return { message: "Saved" };
        },
      },
      { method: "GET", path: `${P}/auth`, reply: () => REFRESHED },
    ]);
    await trayApi("PUT", "/orders/1", { body: { Order: { store_note: "x" } } });
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      `PUT ${P}/orders/1`,
      `GET ${P}/auth`,
      `PUT ${P}/orders/1`,
    ]);
    expect(calls[2].query.get("access_token")).toBe("token-2");
    expect(calls[2].body).toEqual({ Order: { store_note: "x" } });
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
