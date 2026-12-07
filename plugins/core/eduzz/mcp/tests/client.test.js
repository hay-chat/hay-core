import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { mockFetch } = require("./harness");
const { eduzzApi, resetToken, settings } = require("../lib/client");

process.env.EDUZZ_CLIENT_ID = "client-id";
process.env.EDUZZ_CLIENT_SECRET = "client-secret";
settings.retryDelayMs = 0;

const tokenRoute = (tokens) => ({
  method: "POST",
  path: "/oauth/token",
  reply: () => ({ access_token: tokens.shift(), token_type: "bearer" }),
});

beforeEach(() => resetToken());

describe("eduzzApi", () => {
  it("gets a client-credentials token once and reuses it", async () => {
    const { calls } = mockFetch([
      tokenRoute(["tok-1"]),
      { path: "/myeduzz/v1/products", reply: () => ({ items: [] }) },
    ]);
    await eduzzApi("GET", "/myeduzz/v1/products");
    await eduzzApi("GET", "/myeduzz/v1/products");
    const tokenCalls = calls.filter((c) => c.path === "/oauth/token");
    expect(tokenCalls).toHaveLength(1);
    expect(tokenCalls[0].url.host).toBe("accounts-api.eduzz.com");
    expect(tokenCalls[0].body).toEqual({
      grant_type: "client_credentials",
      client_id: "client-id",
      client_secret: "client-secret",
    });
    const apiCall = calls.find((c) => c.path === "/myeduzz/v1/products");
    expect(apiCall.url.host).toBe("api.eduzz.com");
    expect(apiCall.headers.Authorization).toBe("Bearer tok-1");
  });

  it("fetches a new token once when Eduzz rejects the current one (replaced token)", async () => {
    const seen = [];
    mockFetch([
      tokenRoute(["tok-old", "tok-new"]),
      {
        path: "/myeduzz/v1/products",
        reply: (ctx) => {
          seen.push(ctx.headers.Authorization);
          return ctx.headers.Authorization === "Bearer tok-new"
            ? { items: [1] }
            : { status: 401, body: { message: "Unauthorized" } };
        },
      },
    ]);
    expect(await eduzzApi("GET", "/myeduzz/v1/products")).toEqual({ items: [1] });
    expect(seen).toEqual(["Bearer tok-old", "Bearer tok-new"]);
  });

  it("reports AUTH_FAILED when the app credentials are rejected", async () => {
    mockFetch([{ method: "POST", path: "/oauth/token", reply: () => ({ status: 404, body: { message: "Aplicação não encontrada" } }) }]);
    await expect(eduzzApi("GET", "/myeduzz/v1/products")).rejects.toMatchObject({ code: "AUTH_FAILED" });
  });

  it("reports AUTH_FAILED when a fresh token is rejected too", async () => {
    mockFetch([
      tokenRoute(["a", "b"]),
      { path: "/myeduzz/v1/products", reply: () => ({ status: 401, body: { message: "Unauthorized" } }) },
    ]);
    await expect(eduzzApi("GET", "/myeduzz/v1/products")).rejects.toMatchObject({
      code: "AUTH_FAILED",
      message: expect.stringContaining("reconnected"),
    });
  });

  it("names the missing scope on 403", async () => {
    mockFetch([
      tokenRoute(["tok-1"]),
      { path: "/myeduzz/v1/sales", reply: () => ({ status: 403, body: { message: "Permissão insuficiente" } }) },
    ]);
    await expect(
      eduzzApi("GET", "/myeduzz/v1/sales", { scope: "myeduzz_sales_read" }),
    ).rejects.toMatchObject({ code: "SCOPE_MISSING", message: expect.stringContaining("myeduzz_sales_read") });
  });

  it("retries a 429, then reports RATE_LIMITED", async () => {
    const { calls } = mockFetch([
      tokenRoute(["tok-1"]),
      { path: "/myeduzz/v1/sales", reply: () => ({ status: 429, body: { message: "Too many requests" } }) },
    ]);
    await expect(eduzzApi("GET", "/myeduzz/v1/sales")).rejects.toMatchObject({ code: "RATE_LIMITED" });
    expect(calls.filter((c) => c.path === "/myeduzz/v1/sales")).toHaveLength(4);
  });

  it("retries a GET on 5xx, then reports PROVIDER_DOWN", async () => {
    const { calls } = mockFetch([
      tokenRoute(["tok-1"]),
      { path: "/myeduzz/v1/products", reply: () => ({ status: 503, body: { message: "down" } }) },
    ]);
    await expect(eduzzApi("GET", "/myeduzz/v1/products")).rejects.toMatchObject({ code: "PROVIDER_DOWN" });
    expect(calls.filter((c) => c.path === "/myeduzz/v1/products")).toHaveLength(4);
  });

  it("never replays a POST after a 5xx or network failure", async () => {
    const path = "/myeduzz/v1/subscriptions/bulk-cancel";
    const first = mockFetch([tokenRoute(["tok-1"]), { method: "POST", path, reply: () => ({ status: 500, body: {} }) }]);
    await expect(eduzzApi("POST", path, { body: {} })).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    expect(first.calls.filter((c) => c.path === path)).toHaveLength(1);

    const second = mockFetch([{ method: "POST", path, reply: () => new Error("socket hang up") }]);
    await expect(eduzzApi("POST", path, { body: {} })).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    expect(second.calls.filter((c) => c.path === path)).toHaveLength(1);
  });

  it("relays Eduzz's validation message", async () => {
    mockFetch([
      tokenRoute(["tok-1"]),
      {
        path: "/myeduzz/v1/sales",
        reply: () => ({
          status: 422,
          body: { message: "Dados inválidos", code: "VAL_001", errors: [{ field: "startDate", message: "obrigatório" }] },
        }),
      },
    ]);
    await expect(eduzzApi("GET", "/myeduzz/v1/sales")).rejects.toMatchObject({
      code: "BAD_INPUT",
      message: "Eduzz refused: Dados inválidos; startDate: obrigatório",
      details: { eduzzCode: "VAL_001" },
    });
  });
});
