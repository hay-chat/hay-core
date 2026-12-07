import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { mockFetch } = require("./harness");
const { mcApi } = require("../lib/client");

const problem = (status, title, detail) => ({ status, body: { type: "x", title, status, detail } });

beforeEach(() => {
  process.env.MAILCHIMP_ACCESS_TOKEN = "tok-us6";
  process.env.MAILCHIMP_DC = "us6";
});
afterEach(() => {
  vi.useRealTimers();
});

describe("mcApi", () => {
  it("calls the account's data center with a Bearer token and joins list query values", async () => {
    const { calls } = mockFetch([{ method: "GET", path: "/lists", reply: () => ({ lists: [] }) }]);
    await mcApi("GET", "/lists", { query: { fields: ["a", "b"], count: 5, empty: "" } });
    expect(calls[0].url.href).toBe("https://us6.api.mailchimp.com/3.0/lists?fields=a%2Cb&count=5");
    expect(calls[0].init.headers.Authorization).toBe("Bearer tok-us6");
  });

  it("refuses to run without a valid data center", async () => {
    process.env.MAILCHIMP_DC = "evil.example.com/";
    await expect(mcApi("GET", "/lists")).rejects.toMatchObject({ code: "INTERNAL" });
  });

  it("relays the problem detail and field errors on a 400", async () => {
    mockFetch([
      {
        method: "PUT",
        path: "/lists/L1/members/x",
        reply: () => ({
          status: 400,
          body: {
            title: "Invalid Resource",
            status: 400,
            detail: "Your merge fields were invalid.",
            errors: [{ field: "ADDRESS", message: "Please enter a complete address" }],
          },
        }),
      },
    ]);
    await expect(mcApi("PUT", "/lists/L1/members/x", { body: {} })).rejects.toMatchObject({
      code: "BAD_INPUT",
      status: 400,
      title: "Invalid Resource",
      message:
        "Mailchimp refused: Your merge fields were invalid. — ADDRESS: Please enter a complete address",
    });
  });

  it("maps 404 to NOT_FOUND", async () => {
    mockFetch([]);
    await expect(mcApi("GET", "/lists/nope")).rejects.toMatchObject({
      code: "NOT_FOUND",
      status: 404,
    });
  });

  it("retries a 429 honouring Retry-After, then succeeds", async () => {
    vi.useFakeTimers();
    let n = 0;
    const { calls } = mockFetch([
      {
        method: "POST",
        path: "/lists/L1/members/x/tags",
        reply: () =>
          ++n === 1
            ? { ...problem(429, "Too Many Requests"), headers: { "retry-after": "2" } }
            : { status: 204, body: null },
      },
    ]);
    const pending = mcApi("POST", "/lists/L1/members/x/tags", { body: { tags: [] } });
    await vi.advanceTimersByTimeAsync(2000);
    await expect(pending).resolves.toBeNull();
    expect(calls).toHaveLength(2);
  });

  it("gives up on a persistent 429 with RATE_LIMITED", async () => {
    vi.useFakeTimers();
    const { calls } = mockFetch([
      { method: "GET", path: "/lists", reply: () => problem(429, "Too Many Requests") },
    ]);
    const pending = mcApi("GET", "/lists").catch((e) => e);
    await vi.advanceTimersByTimeAsync(10000);
    const err = await pending;
    expect(err.code).toBe("RATE_LIMITED");
    expect(err.retryable).toBe(true);
    expect(calls).toHaveLength(4);
  });

  it("retries a GET on 5xx but never a write", async () => {
    vi.useFakeTimers();
    let n = 0;
    const get = mockFetch([
      {
        method: "GET",
        path: "/lists",
        reply: () => (++n === 1 ? problem(502, "Bad Gateway") : { lists: [] }),
      },
    ]);
    const pending = mcApi("GET", "/lists");
    await vi.advanceTimersByTimeAsync(1000);
    await expect(pending).resolves.toEqual({ lists: [] });
    expect(get.calls).toHaveLength(2);

    const patch = mockFetch([
      { method: "PATCH", path: "/lists/L1/members/x", reply: () => problem(500, "Internal") },
    ]);
    await expect(mcApi("PATCH", "/lists/L1/members/x", { body: {} })).rejects.toMatchObject({
      code: "OUTCOME_UNKNOWN",
    });
    expect(patch.calls).toHaveLength(1);
  });

  it("reports a network failure on a write as OUTCOME_UNKNOWN without retrying", async () => {
    let n = 0;
    global.fetch = async () => {
      n += 1;
      throw new Error("socket hang up");
    };
    await expect(mcApi("PUT", "/lists/L1/members/x", { body: {} })).rejects.toMatchObject({
      code: "OUTCOME_UNKNOWN",
    });
    expect(n).toBe(1);
  });
});
