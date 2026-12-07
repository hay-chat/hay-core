/**
 * Request helper: auth header, query encoding, retry policy and how Google's
 * errors map onto the shared tool-error codes.
 */
import { createRequire } from "node:module";
import { describe, it, expect, beforeEach } from "vitest";

const require = createRequire(import.meta.url);
const { mockFetch, googleError } = require("./harness");
const { gcal, timing } = require("../lib/client");

beforeEach(() => {
  timing.baseMs = 0;
  process.env.GOOGLE_CALENDAR_ACCESS_TOKEN = "ya29.test-token";
});

async function codeOf(promise) {
  try {
    await promise;
  } catch (err) {
    return err.code;
  }
  return "resolved";
}

describe("gcal", () => {
  it("sends the bearer token and repeats array query params", async () => {
    const calls = mockFetch([
      { path: "/calendar/v3/calendars/primary/events", reply: () => ({ items: [] }) },
    ]);
    await gcal("GET", "/calendars/primary/events", {
      query: { privateExtendedProperty: ["a=1", "b=2"], pageToken: undefined },
    });
    expect(calls[0].init.headers.Authorization).toBe("Bearer ya29.test-token");
    expect(calls[0].query.getAll("privateExtendedProperty")).toEqual(["a=1", "b=2"]);
    expect(calls[0].query.has("pageToken")).toBe(false);
  });

  it("fails as AUTH_FAILED without a token, before any request", async () => {
    process.env.GOOGLE_CALENDAR_ACCESS_TOKEN = "";
    const calls = mockFetch([]);
    expect(await codeOf(gcal("GET", "/x"))).toBe("AUTH_FAILED");
    expect(calls).toHaveLength(0);
  });

  it("retries 429 and 403 rate limits for any method", async () => {
    let n = 0;
    const calls = mockFetch([
      {
        method: "POST",
        path: "/calendar/v3/calendars/primary/events",
        reply: () => {
          n += 1;
          if (n === 1) return googleError(429, "rateLimitExceeded");
          if (n === 2) return googleError(403, "userRateLimitExceeded");
          return { id: "evt1" };
        },
      },
    ]);
    expect(await gcal("POST", "/calendars/primary/events", { body: {} })).toEqual({ id: "evt1" });
    expect(calls).toHaveLength(3);
  });

  it("gives up on a persistent rate limit as RATE_LIMITED", async () => {
    const calls = mockFetch([
      { path: "/calendar/v3/x", reply: () => googleError(429, "rateLimitExceeded") },
    ]);
    expect(await codeOf(gcal("GET", "/x"))).toBe("RATE_LIMITED");
    expect(calls).toHaveLength(4);
  });

  it("retries a 5xx on reads, never on writes", async () => {
    let reads = 0;
    mockFetch([
      {
        path: "/calendar/v3/x",
        reply: () => (++reads < 2 ? googleError(503, "backendError") : { ok: true }),
      },
    ]);
    expect(await gcal("GET", "/x")).toEqual({ ok: true });

    const calls = mockFetch([
      { method: "POST", path: "/calendar/v3/x", reply: () => googleError(500, "backendError") },
    ]);
    expect(await codeOf(gcal("POST", "/x", { body: {} }))).toBe("OUTCOME_UNKNOWN");
    expect(calls).toHaveLength(1);
  });

  it("treats the freeBusy POST as a retryable read", async () => {
    let n = 0;
    mockFetch([
      {
        method: "POST",
        path: "/calendar/v3/freeBusy",
        reply: () => (++n < 2 ? googleError(500, "backendError") : { calendars: {} }),
      },
    ]);
    expect(await gcal("POST", "/freeBusy", { body: {}, idempotent: true })).toEqual({
      calendars: {},
    });
  });

  it("reports a network failure on a write as OUTCOME_UNKNOWN and does not replay it", async () => {
    let n = 0;
    global.fetch = async () => {
      n += 1;
      throw new Error("socket hang up");
    };
    expect(await codeOf(gcal("DELETE", "/x"))).toBe("OUTCOME_UNKNOWN");
    expect(n).toBe(1);
    n = 0;
    expect(await codeOf(gcal("GET", "/x"))).toBe("PROVIDER_DOWN");
    expect(n).toBe(4);
  });

  it.each([
    [401, "authError", "AUTH_FAILED"],
    [403, "insufficientPermissions", "SCOPE_MISSING"],
    [403, "forbidden", "SCOPE_MISSING"],
    [403, "quotaExceeded", "RATE_LIMITED"],
    [404, "notFound", "NOT_FOUND"],
    [410, "deleted", "NOT_FOUND"],
    [400, "timeRangeEmpty", "BAD_INPUT"],
    [409, "duplicate", "PROVIDER_REFUSED"],
  ])("maps HTTP %i %s to %s", async (status, reason, code) => {
    mockFetch([{ path: "/calendar/v3/x", reply: () => googleError(status, reason) }]);
    expect(await codeOf(gcal("GET", "/x"))).toBe(code);
  });

  it("relays Google's message on a bad request, without the token", async () => {
    mockFetch([
      { path: "/calendar/v3/x", reply: () => googleError(400, "invalid", "Invalid start time.") },
    ]);
    const err = await gcal("GET", "/x").catch((e) => e);
    expect(err.message).toContain("Invalid start time.");
    expect(JSON.stringify(err)).not.toContain("ya29");
  });
});
