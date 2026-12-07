import { describe, it, expect, beforeEach, vi } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { mockFetch } = require("./harness");
const { calApi, calListAll } = require("../lib/client");

beforeEach(() => {
  process.env.CALENDLY_ACCESS_TOKEN = "test-token";
});

describe("calApi", () => {
  it("accepts a path or a full Calendly URI and sends the Bearer token", async () => {
    const { calls } = mockFetch([
      { path: "/event_types/ET1", reply: () => ({ resource: { uri: "x" } }) },
    ]);
    await calApi("GET", "https://api.calendly.com/event_types/ET1");
    await calApi("GET", "/event_types/ET1", { query: { a: 1, b: undefined, c: "" } });
    expect(calls).toHaveLength(2);
    expect(calls[0].init.headers.Authorization).toBe("Bearer test-token");
    expect([...calls[1].query.keys()]).toEqual(["a"]);
  });

  it("never sends the token to another host", async () => {
    const { calls } = mockFetch([]);
    await expect(calApi("GET", "https://evil.example.com/users/me")).rejects.toMatchObject({
      code: "BAD_INPUT",
    });
    expect(calls).toEqual([]);
  });

  it("fails clearly without a token", async () => {
    delete process.env.CALENDLY_ACCESS_TOKEN;
    mockFetch([]);
    await expect(calApi("GET", "/users/me")).rejects.toMatchObject({ code: "INTERNAL" });
  });

  it("maps statuses to tool error codes with Calendly's own message", async () => {
    const reply = (status, body) => () => ({ status, body });
    mockFetch([
      {
        path: "/a",
        reply: reply(400, {
          title: "Invalid Argument",
          message: "The supplied parameters are invalid.",
          details: [{ parameter: "start_time", message: "must be in the future" }],
        }),
      },
      { path: "/b", reply: reply(401, { title: "Unauthenticated", message: "token expired" }) },
      {
        path: "/c",
        reply: reply(403, {
          title: "Permission Denied",
          message: "Please upgrade your Calendly account to Enterprise.",
        }),
      },
      {
        path: "/d",
        reply: reply(404, {
          title: "Resource Not Found",
          message: "The server could not find the requested resource.",
        }),
      },
    ]);
    await expect(calApi("GET", "/a")).rejects.toMatchObject({
      code: "BAD_INPUT",
      message:
        "Calendly refused: The supplied parameters are invalid. — start_time: must be in the future",
    });
    await expect(calApi("GET", "/b")).rejects.toMatchObject({ code: "AUTH_FAILED", status: 401 });
    await expect(calApi("GET", "/c")).rejects.toMatchObject({ code: "SCOPE_MISSING" });
    await expect(calApi("GET", "/c")).rejects.toThrow(/upgrade your Calendly account/);
    await expect(calApi("GET", "/d")).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("retries 5xx on reads, then reports PROVIDER_DOWN", async () => {
    let hits = 0;
    mockFetch([
      {
        path: "/flaky",
        reply: () => {
          hits += 1;
          return { status: 502, body: null };
        },
      },
    ]);
    vi.useFakeTimers();
    try {
      const pending = expect(calApi("GET", "/flaky")).rejects.toMatchObject({
        code: "PROVIDER_DOWN",
        retryable: true,
      });
      await vi.runAllTimersAsync();
      await pending;
    } finally {
      vi.useRealTimers();
    }
    expect(hits).toBe(4);
  });

  it("gives up on persistent rate limiting with RATE_LIMITED", async () => {
    let hits = 0;
    mockFetch([
      {
        method: "POST",
        path: "/busy",
        reply: () => {
          hits += 1;
          return { status: 429, body: {}, headers: { "retry-after": "0.001" } };
        },
      },
    ]);
    await expect(calApi("POST", "/busy", { body: {} })).rejects.toMatchObject({
      code: "RATE_LIMITED",
    });
    expect(hits).toBe(4);
  });

  it("does not replay a write after a network failure", async () => {
    let hits = 0;
    global.fetch = async () => {
      hits += 1;
      throw new Error("socket hang up");
    };
    await expect(calApi("POST", "/invitees", { body: {} })).rejects.toMatchObject({
      code: "OUTCOME_UNKNOWN",
    });
    expect(hits).toBe(1);
  });
});

describe("calListAll", () => {
  it("follows next_page_token and reports truncation", async () => {
    const { calls } = mockFetch([
      {
        path: "/event_types",
        reply: ({ query }) =>
          query.get("page_token")
            ? { collection: [{ id: 2 }], pagination: { next_page_token: null } }
            : { collection: [{ id: 1 }], pagination: { next_page_token: "p2" } },
      },
    ]);
    const all = await calListAll("/event_types", { user: "u" });
    expect(all).toEqual({ items: [{ id: 1 }, { id: 2 }], truncated: false });
    expect(calls[0].query.get("count")).toBe("100");
    const one = await calListAll("/event_types", {}, { maxPages: 1 });
    expect(one.truncated).toBe(true);
  });
});
