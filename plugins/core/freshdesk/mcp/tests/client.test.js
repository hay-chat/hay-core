import { createRequire } from "node:module";
import { describe, it, expect } from "vitest";

const require = createRequire(import.meta.url);
const { mockFetch } = require("./harness");
const { fdApi } = require("../lib/client");

describe("fdApi", () => {
  it("calls the account's API with the key as Basic username and X as password", async () => {
    const { calls } = mockFetch([{ path: "/agents/me", reply: () => ({ id: 1 }) }]);
    await fdApi("GET", "/agents/me");
    expect(calls[0].url.origin).toBe("https://acme.freshdesk.com");
    expect(calls[0].url.pathname).toBe("/api/v2/agents/me");
    const expected = "Basic " + Buffer.from("test-key:X").toString("base64");
    expect(calls[0].init.headers.Authorization).toBe(expected);
  });

  it("maps 401 to AUTH_FAILED with a reconnect hint", async () => {
    mockFetch([
      { path: "/tickets/1", reply: () => ({ status: 401, body: { code: "invalid_credentials" } }) },
    ]);
    await expect(fdApi("GET", "/tickets/1")).rejects.toMatchObject({
      code: "AUTH_FAILED",
      message: expect.stringMatching(/reconnected/),
    });
  });

  it("relays Freshdesk's validation errors on 400", async () => {
    mockFetch([
      {
        method: "POST",
        path: "/tickets",
        reply: () => ({
          status: 400,
          body: {
            description: "Validation failed",
            errors: [
              {
                field: "group_id",
                message: "There is no group matching the given group_id",
                code: "invalid_value",
              },
            ],
          },
        }),
      },
    ]);
    await expect(fdApi("POST", "/tickets", { body: {} })).rejects.toMatchObject({
      code: "BAD_INPUT",
      message: expect.stringContaining("group_id: There is no group matching"),
    });
  });

  it("retries a 429 and then reports RATE_LIMITED", async () => {
    const { calls } = mockFetch([
      {
        path: "/contacts",
        reply: () => ({ status: 429, body: {}, headers: { "retry-after": "0" } }),
      },
    ]);
    await expect(fdApi("GET", "/contacts")).rejects.toMatchObject({
      code: "RATE_LIMITED",
      retryable: true,
    });
    expect(calls).toHaveLength(4);
  });

  it("retries a GET on 5xx and succeeds", async () => {
    let n = 0;
    mockFetch([
      { path: "/groups", reply: () => (++n < 2 ? { status: 503, body: {} } : [{ id: 1 }]) },
    ]);
    await expect(fdApi("GET", "/groups")).resolves.toEqual([{ id: 1 }]);
  });

  it("never replays a write after a 5xx: OUTCOME_UNKNOWN", async () => {
    const { calls } = mockFetch([
      { method: "POST", path: "/tickets/1/reply", reply: () => ({ status: 502, body: {} }) },
    ]);
    await expect(fdApi("POST", "/tickets/1/reply", { body: {} })).rejects.toMatchObject({
      code: "OUTCOME_UNKNOWN",
    });
    expect(calls).toHaveLength(1);
  });

  it("never replays a write after a network error", async () => {
    let n = 0;
    global.fetch = async () => {
      n += 1;
      throw new Error("socket hang up");
    };
    await expect(fdApi("PUT", "/tickets/1", { body: {} })).rejects.toMatchObject({
      code: "OUTCOME_UNKNOWN",
    });
    expect(n).toBe(1);
  });
});
