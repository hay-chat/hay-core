import { createRequire } from "node:module";
import { describe, it, expect } from "vitest";

const require = createRequire(import.meta.url);
const { mockFetch, TOKEN } = require("./harness");
const { mdApi, redact } = require("../lib/client");

describe("mdApi", () => {
  it("calls the public API with the key as the token query parameter", async () => {
    const { calls } = mockFetch([{ path: "/persons", reply: () => [] }]);
    await mdApi("GET", "/persons", { query: { $top: 1 } });
    expect(calls[0].url.origin).toBe("https://api.movidesk.com");
    expect(calls[0].url.pathname).toBe("/public/v1/persons");
    expect(calls[0].query.get("token")).toBe(TOKEN);
    expect(calls[0].query.get("$top")).toBe("1");
  });

  it("maps 401 to AUTH_FAILED with a reconnect hint and no key", async () => {
    mockFetch([{ path: "/tickets", reply: () => ({ status: 401, body: "Unauthorized" }) }]);
    const err = await mdApi("GET", "/tickets").catch((e) => e);
    expect(err).toMatchObject({
      code: "AUTH_FAILED",
      message: expect.stringMatching(/reconnected/),
    });
    expect(JSON.stringify({ m: err.message, d: err.details })).not.toContain(TOKEN);
  });

  it("relays Movidesk's refusal on 400 with the key removed", async () => {
    mockFetch([
      {
        method: "POST",
        path: "/tickets",
        reply: () => ({
          status: 400,
          body: { message: `Categoria inválida (token=${TOKEN})` },
        }),
      },
    ]);
    const err = await mdApi("POST", "/tickets", { body: {} }).catch((e) => e);
    expect(err.code).toBe("BAD_INPUT");
    expect(err.message).toContain("Categoria inválida");
    expect(err.message).not.toContain(TOKEN);
    expect(err.details).toEqual({ method: "POST", path: "/tickets", status: 400 });
  });

  it("waits a short retry-after once on 429, then reports RATE_LIMITED", async () => {
    const { calls } = mockFetch([
      {
        path: "/tickets",
        reply: () => ({ status: 429, body: "", headers: { "retry-after": "0.001" } }),
      },
    ]);
    await expect(mdApi("GET", "/tickets")).rejects.toMatchObject({
      code: "RATE_LIMITED",
      retryable: true,
    });
    expect(calls).toHaveLength(2);
  });

  it("does not sit out a long lock-out: reports RATE_LIMITED with the wait", async () => {
    const { calls } = mockFetch([
      {
        path: "/tickets",
        reply: () => ({ status: 429, body: "", headers: { "retry-after": "60" } }),
      },
    ]);
    await expect(mdApi("GET", "/tickets")).rejects.toMatchObject({
      code: "RATE_LIMITED",
      message: expect.stringContaining("60 seconds"),
    });
    expect(calls).toHaveLength(1);
  });

  it("retries a GET once on 5xx and succeeds", async () => {
    let n = 0;
    mockFetch([
      { path: "/persons", reply: () => (++n < 2 ? { status: 503, body: "" } : [{ id: "1" }]) },
    ]);
    await expect(mdApi("GET", "/persons")).resolves.toEqual([{ id: "1" }]);
  });

  it("never replays a write after a 5xx: OUTCOME_UNKNOWN", async () => {
    const { calls } = mockFetch([
      { method: "PATCH", path: "/tickets", reply: () => ({ status: 502, body: "" }) },
    ]);
    await expect(mdApi("PATCH", "/tickets", { body: {} })).rejects.toMatchObject({
      code: "OUTCOME_UNKNOWN",
    });
    expect(calls).toHaveLength(1);
  });

  it("never replays a write after a network error, and never quotes the error text", async () => {
    let n = 0;
    global.fetch = async () => {
      n += 1;
      throw new TypeError(`fetch failed https://api.movidesk.com/public/v1/tickets?token=${TOKEN}`);
    };
    const err = await mdApi("PATCH", "/tickets", { body: {} }).catch((e) => e);
    expect(err.code).toBe("OUTCOME_UNKNOWN");
    expect(n).toBe(1);
    expect(JSON.stringify({ m: err.message, d: err.details })).not.toContain(TOKEN);
  });

  it("reads a bare id answer", async () => {
    mockFetch([{ method: "POST", path: "/tickets", reply: () => ({ status: 200, body: "1234" }) }]);
    await expect(mdApi("POST", "/tickets", { body: {} })).resolves.toBe(1234);
  });

  it("redact removes the key and any token query value", () => {
    expect(redact(`a ${TOKEN} b ?token=other&x=1`)).toBe("a [redacted] b ?token=[redacted]&x=1");
  });
});
