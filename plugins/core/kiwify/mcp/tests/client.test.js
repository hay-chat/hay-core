import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { mockFetch } = require("./harness");
const { kwApi, resetToken, settings } = require("../lib/client");

process.env.KIWIFY_CLIENT_ID = "client-id";
process.env.KIWIFY_CLIENT_SECRET = "client-secret";
process.env.KIWIFY_ACCOUNT_ID = "acct-1";
settings.retryDelayMs = 0;

const tokenRoute = (tokens) => ({
  method: "POST",
  path: "/v1/oauth/token",
  reply: () => ({ access_token: tokens.shift(), expires_in: "86400" }),
});

beforeEach(() => resetToken());

describe("kwApi", () => {
  it("exchanges the client credentials once and reuses the token", async () => {
    const { calls } = mockFetch([
      tokenRoute(["tok-1"]),
      { path: "/v1/products", reply: () => ({ data: [] }) },
    ]);
    await kwApi("GET", "/products");
    await kwApi("GET", "/products");
    const tokenCalls = calls.filter((c) => c.path === "/v1/oauth/token");
    expect(tokenCalls).toHaveLength(1);
    expect(tokenCalls[0].form).toEqual({ client_id: "client-id", client_secret: "client-secret" });
  });

  it("fetches a new token once when Kiwify rejects the current one", async () => {
    const seen = [];
    mockFetch([
      tokenRoute(["tok-old", "tok-new"]),
      {
        path: "/v1/products",
        reply: (ctx) => {
          seen.push(ctx.headers.Authorization);
          return ctx.headers.Authorization === "Bearer tok-new"
            ? { data: [1] }
            : { status: 400, body: { error: "auth_error", message: "Invalid token" } };
        },
      },
    ]);
    expect(await kwApi("GET", "/products")).toEqual({ data: [1] });
    expect(seen).toEqual(["Bearer tok-old", "Bearer tok-new"]);
  });

  it("retries a GET on 5xx, then reports PROVIDER_DOWN", async () => {
    const { calls } = mockFetch([
      tokenRoute(["tok-1"]),
      { path: "/v1/products", reply: () => ({ status: 503, body: { message: "down" } }) },
    ]);
    await expect(kwApi("GET", "/products")).rejects.toMatchObject({ code: "PROVIDER_DOWN" });
    expect(calls.filter((c) => c.path === "/v1/products")).toHaveLength(4);
  });

  it("recovers from a 429 on retry", async () => {
    let n = 0;
    mockFetch([
      tokenRoute(["tok-1"]),
      {
        path: "/v1/products",
        reply: () => (++n === 1 ? { status: 429, body: {} } : { data: ["ok"] }),
      },
    ]);
    expect(await kwApi("GET", "/products")).toEqual({ data: ["ok"] });
  });

  it("maps a 404 to NOT_FOUND with Kiwify's message", async () => {
    mockFetch([
      tokenRoute(["tok-1"]),
      { path: "/v1/sales/x", reply: () => ({ status: 404, body: { message: "Sale not found" } }) },
    ]);
    await expect(kwApi("GET", "/sales/x")).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: "Kiwify refused: Sale not found",
    });
  });

  it("fails without credentials before any request", async () => {
    const { calls } = mockFetch([]);
    delete process.env.KIWIFY_ACCOUNT_ID;
    try {
      await expect(kwApi("GET", "/products")).rejects.toMatchObject({ code: "INTERNAL" });
      expect(calls).toHaveLength(0);
    } finally {
      process.env.KIWIFY_ACCOUNT_ID = "acct-1";
    }
  });
});
