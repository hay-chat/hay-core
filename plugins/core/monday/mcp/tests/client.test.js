import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { mockFetch } = require("./harness");
const { monday, setTiming, API_URL } = require("../lib/client");

const Q = "query Ping($x: String) { me { id } }";
const M = "mutation Touch($id: ID!) { create_update(item_id: $id, body: \"x\") { id } }";

beforeEach(() => {
  process.env.MONDAY_API_TOKEN = "tok_test";
  delete process.env.MONDAY_ACCESS_TOKEN;
  delete process.env.MONDAY_API_VERSION;
  setTiming({ maxWaitMs: 50, backoffMs: 1 });
});

const codeOf = (fn) => fn.then(() => null, (e) => e.code);

describe("monday client", () => {
  it("posts the constant document with variables, the version header and the raw personal token", async () => {
    const { calls } = mockFetch({ Ping: () => ({ me: { id: "1" } }) });
    const data = await monday(Q, { x: 'a" } evil { x' });
    expect(data).toEqual({ me: { id: "1" } });
    expect(calls[0].url).toBe(API_URL);
    expect(calls[0].query).toBe(Q);
    expect(calls[0].variables).toEqual({ x: 'a" } evil { x' });
    expect(calls[0].headers.Authorization).toBe("tok_test");
    expect(calls[0].headers["API-Version"]).toBe("2026-10");
  });

  it("sends an OAuth token as Bearer and honours the configured version", async () => {
    process.env.MONDAY_ACCESS_TOKEN = "oauth_tok";
    process.env.MONDAY_API_VERSION = "2027-01";
    const { calls } = mockFetch({ Ping: () => ({ me: { id: "1" } }) });
    await monday(Q);
    expect(calls[0].headers.Authorization).toBe("Bearer oauth_tok");
    expect(calls[0].headers["API-Version"]).toBe("2027-01");
  });

  it("waits retry_in_seconds and retries once on an exhausted complexity budget", async () => {
    let n = 0;
    const { calls } = mockFetch({
      Ping: () =>
        ++n === 1
          ? {
              status: 429,
              body: {
                errors: [
                  {
                    message: "Complexity budget exhausted",
                    extensions: { code: "COMPLEXITY_BUDGET_EXHAUSTED", retry_in_seconds: 0.01, status_code: 429 },
                  },
                ],
              },
            }
          : { me: { id: "1" } },
    });
    expect(await monday(Q)).toEqual({ me: { id: "1" } });
    expect(calls).toHaveLength(2);
  });

  it("retries a rate-limited mutation too (it was refused before running)", async () => {
    let n = 0;
    const { calls } = mockFetch({
      Touch: () =>
        ++n === 1
          ? { status: 429, body: { errors: [{ message: "Rate Limit Exceeded" }] }, headers: { "Retry-After": "0" } }
          : { create_update: { id: "9" } },
    });
    expect(await monday(M, { id: "1" })).toEqual({ create_update: { id: "9" } });
    expect(calls).toHaveLength(2);
  });

  it("returns RATE_LIMITED with the wait when monday asks for longer than a chat turn", async () => {
    const { calls } = mockFetch({
      Ping: () => ({
        status: 200,
        body: { errors: [{ message: "Complexity budget exhausted", extensions: { code: "COMPLEXITY_BUDGET_EXHAUSTED", retry_in_seconds: 42 } }] },
      }),
    });
    const err = await monday(Q).catch((e) => e);
    expect(err.code).toBe("RATE_LIMITED");
    expect(err.retryable).toBe(true);
    expect(err.details.retryInSeconds).toBe(42);
    expect(err.message).toMatch(/42 seconds/);
    expect(calls).toHaveLength(1);
  });

  it("reads the legacy 'reset in N seconds' message", async () => {
    mockFetch({
      Ping: () => ({ body: { error_code: "ComplexityException", status_code: 429, error_message: "Complexity budget exhausted, query cost 30001 budget remaining 10 out of 1000000 reset in 33 seconds" } }),
    });
    const err = await monday(Q).catch((e) => e);
    expect(err.code).toBe("RATE_LIMITED");
    expect(err.details.retryInSeconds).toBe(33);
  });

  it("does not retry the daily limit", async () => {
    const { calls } = mockFetch({ Ping: () => ({ body: { errors: [{ message: "Daily limit", extensions: { code: "DAILY_LIMIT_EXCEEDED" } }] } }) });
    const err = await monday(Q).catch((e) => e);
    expect(err.code).toBe("RATE_LIMITED");
    expect(err.retryable).toBe(false);
    expect(calls).toHaveLength(1);
  });

  it("maps 401 to AUTH_FAILED", async () => {
    mockFetch({ Ping: () => ({ status: 401, body: { errors: [{ message: "Not Authenticated" }] } }) });
    expect(await codeOf(monday(Q))).toBe("AUTH_FAILED");
  });

  it("maps permission, not-found and value errors from HTTP 200 bodies", async () => {
    const err = (code) => () => ({ body: { errors: [{ message: code, extensions: { code } }] } });
    mockFetch({ Ping: err("UserUnauthorizedException") });
    expect(await codeOf(monday(Q))).toBe("SCOPE_MISSING");
    mockFetch({ Ping: err("missingRequiredPermissions") });
    expect(await codeOf(monday(Q))).toBe("SCOPE_MISSING");
    mockFetch({ Ping: err("InvalidItemIdException") });
    expect(await codeOf(monday(Q))).toBe("NOT_FOUND");
    mockFetch({ Ping: err("ColumnValueException") });
    expect(await codeOf(monday(Q))).toBe("BAD_INPUT");
    mockFetch({ Ping: err("SomethingNew") });
    expect(await codeOf(monday(Q))).toBe("PROVIDER_REFUSED");
  });

  it("retries a query on 5xx and network errors", async () => {
    let n = 0;
    const { calls } = mockFetch({
      Ping: () => {
        n += 1;
        if (n === 1) throw new Error("socket hang up");
        if (n === 2) return { status: 502, body: null };
        return { me: { id: "1" } };
      },
    });
    expect(await monday(Q)).toEqual({ me: { id: "1" } });
    expect(calls).toHaveLength(3);
  });

  it("never replays a mutation after a 5xx or a network error", async () => {
    let calls = mockFetch({ Touch: () => ({ status: 500, body: { error_message: "Internal" } }) }).calls;
    expect(await codeOf(monday(M, { id: "1" }))).toBe("OUTCOME_UNKNOWN");
    expect(calls).toHaveLength(1);
    calls = mockFetch({ Touch: () => { throw new Error("timeout"); } }).calls;
    expect(await codeOf(monday(M, { id: "1" }))).toBe("OUTCOME_UNKNOWN");
    expect(calls).toHaveLength(1);
  });

  it("refuses to run without a token", async () => {
    delete process.env.MONDAY_API_TOKEN;
    expect(await codeOf(monday(Q))).toBe("INTERNAL");
  });
});
