import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { mockFetch } = require("./harness");
const { guestyApi, resetToken, settings } = require("../lib/client");

settings.retryDelayMs = 0;

const tokenRoute = (tokens) => ({
  method: "POST",
  path: "/oauth2/token",
  reply: () => ({ access_token: tokens.shift(), expires_in: 86400, token_type: "Bearer" }),
});

function setEnv({ token = "tok-env", expiresInMs = 20 * 3600 * 1000 } = {}) {
  process.env.GUESTY_ACCESS_TOKEN = token;
  process.env.GUESTY_TOKEN_EXPIRES_AT = new Date(Date.now() + expiresInMs).toISOString();
  process.env.GUESTY_CLIENT_ID = "client-id";
  process.env.GUESTY_CLIENT_SECRET = "client-secret";
}

beforeEach(() => {
  resetToken();
  setEnv();
});

describe("guestyApi", () => {
  it("uses the worker's token and never asks Guesty for another while it is valid", async () => {
    const { calls } = mockFetch([tokenRoute(["tok-new"]), { path: "/v1/listings", reply: () => ({ results: [] }) }]);
    await guestyApi("GET", "/listings", { query: { limit: 1, fields: "_id" } });
    await guestyApi("GET", "/listings");
    expect(calls.filter((c) => c.path === "/oauth2/token")).toHaveLength(0);
    expect(calls[0].headers.Authorization).toBe("Bearer tok-env");
    expect(calls[0].url.search).toBe("?limit=1&fields=_id");
  });

  it("renews an expired token with the client-credentials form, once", async () => {
    setEnv({ expiresInMs: -1000 });
    const { calls } = mockFetch([tokenRoute(["tok-new"]), { path: "/v1/listings", reply: () => ({ results: [] }) }]);
    await guestyApi("GET", "/listings");
    await guestyApi("GET", "/listings");
    const tokenCalls = calls.filter((c) => c.path === "/oauth2/token");
    expect(tokenCalls).toHaveLength(1);
    expect(tokenCalls[0].form).toEqual({
      grant_type: "client_credentials",
      scope: "open-api",
      client_id: "client-id",
      client_secret: "client-secret",
    });
    expect(calls.at(-1).headers.Authorization).toBe("Bearer tok-new");
  });

  it("renews once on a 401 and retries the request", async () => {
    mockFetch([
      tokenRoute(["tok-new"]),
      {
        path: "/v1/listings",
        reply: (ctx) =>
          ctx.headers.Authorization === "Bearer tok-new" ? { results: [1] } : { status: 401, body: { message: "Unauthorized" } },
      },
    ]);
    expect(await guestyApi("GET", "/listings")).toEqual({ results: [1] });
  });

  it("asks for at most one token an hour, protecting the five-a-day quota", async () => {
    const { calls } = mockFetch([
      tokenRoute(["tok-a", "tok-b", "tok-c"]),
      { path: "/v1/listings", reply: () => ({ status: 401, body: {} }) },
    ]);
    await expect(guestyApi("GET", "/listings")).rejects.toMatchObject({ code: "AUTH_FAILED" });
    await expect(guestyApi("GET", "/listings")).rejects.toMatchObject({ code: "AUTH_FAILED" });
    expect(calls.filter((c) => c.path === "/oauth2/token")).toHaveLength(1);
  });

  it("reports an exhausted token quota as RATE_LIMITED", async () => {
    setEnv({ expiresInMs: -1000 });
    mockFetch([{ method: "POST", path: "/oauth2/token", reply: () => ({ status: 429, body: {} }) }]);
    await expect(guestyApi("GET", "/listings")).rejects.toMatchObject({
      code: "RATE_LIMITED",
      message: expect.stringContaining("five access tokens"),
    });
  });

  it("reports rejected client credentials as AUTH_FAILED", async () => {
    setEnv({ token: "" });
    mockFetch([{ method: "POST", path: "/oauth2/token", reply: () => ({ status: 400, body: { error: "invalid_client" } }) }]);
    await expect(guestyApi("GET", "/listings")).rejects.toMatchObject({ code: "AUTH_FAILED" });
  });

  it("retries a GET on 5xx, then reports PROVIDER_DOWN", async () => {
    const { calls } = mockFetch([{ path: "/v1/listings", reply: () => ({ status: 503, body: { message: "down" } }) }]);
    await expect(guestyApi("GET", "/listings")).rejects.toMatchObject({ code: "PROVIDER_DOWN" });
    expect(calls).toHaveLength(4);
  });

  it("never replays a POST after a network failure (OUTCOME_UNKNOWN)", async () => {
    const { calls } = mockFetch([{ method: "POST", path: "/v1/tasks-open-api/create-single-task", reply: () => new Error("socket hang up") }]);
    await expect(guestyApi("POST", "/tasks-open-api/create-single-task", { body: { title: "x" } })).rejects.toMatchObject({
      code: "OUTCOME_UNKNOWN",
    });
    expect(calls).toHaveLength(1);
  });

  it("recovers from a 429 on retry", async () => {
    let n = 0;
    mockFetch([{ path: "/v1/listings", reply: () => (++n === 1 ? { status: 429, body: {} } : { results: ["ok"] }) }]);
    expect(await guestyApi("GET", "/listings")).toEqual({ results: ["ok"] });
  });

  it("maps a 404 to NOT_FOUND with Guesty's message", async () => {
    mockFetch([{ path: "/v1/listings/x", reply: () => ({ status: 404, body: { error: { message: "Not Found", data: "Listing not found" } } }) }]);
    await expect(guestyApi("GET", "/listings/x")).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: "Guesty refused: Not Found: Listing not found",
    });
  });
});
