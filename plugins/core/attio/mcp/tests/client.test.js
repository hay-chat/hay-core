import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { attioGet, attioPost, attioPut, AttioApiError } = require("../lib/client");

function reply(status, body, headers = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => headers[name.toLowerCase()] ?? null },
    text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
  };
}

async function failure(promise) {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  throw new Error("expected the call to fail");
}

beforeEach(() => {
  process.env.ATTIO_ACCESS_TOKEN = "tok";
});

describe("attioRequest", () => {
  it("calls api.attio.com with the bearer token and query parameters", async () => {
    let seen;
    global.fetch = async (url, init) => {
      seen = { url: String(url), init };
      return reply(200, { data: { id: { record_id: "r" } } });
    };
    await attioPut(
      "/v2/objects/people/records",
      { data: { values: {} } },
      { matching_attribute: "email_addresses" },
    );
    expect(seen.url).toBe(
      "https://api.attio.com/v2/objects/people/records?matching_attribute=email_addresses",
    );
    expect(seen.init.method).toBe("PUT");
    expect(seen.init.headers).toEqual({
      Authorization: "Bearer tok",
      Accept: "application/json",
      "Content-Type": "application/json",
    });
  });

  it("refuses to call without a token", async () => {
    delete process.env.ATTIO_ACCESS_TOKEN;
    let called = false;
    global.fetch = async () => {
      called = true;
      return reply(200, {});
    };
    const err = await failure(attioGet("/v2/self"));
    expect(err.code).toBe("INTERNAL");
    expect(called).toBe(false);
  });

  it("retries a read (GET or /query) after a network error and a 5xx", async () => {
    let n = 0;
    global.fetch = async () => {
      n += 1;
      if (n === 1) throw new Error("socket hang up");
      if (n === 2) return reply(502, "<html>Bad gateway</html>");
      return reply(200, { data: [] });
    };
    expect((await attioPost("/v2/objects/people/records/query", { filter: {} })).data).toEqual([]);
    expect(n).toBe(3);
  }, 10000);

  it("waits for Retry-After on 429, then reports RATE_LIMITED", async () => {
    let n = 0;
    global.fetch = async () => {
      n += 1;
      return reply(
        429,
        {
          status_code: 429,
          type: "rate_limit_error",
          code: "rate_limit_exceeded",
          message: "Rate limit exceeded",
        },
        { "retry-after": new Date(Date.now() + 20).toUTCString() },
      );
    };
    const err = await failure(attioGet("/v2/lists"));
    expect(n).toBe(4);
    expect(err).toBeInstanceOf(AttioApiError);
    expect(err).toMatchObject({ code: "RATE_LIMITED", retryable: true, status: 429 });
  });

  it("retries a write only on 429, which Attio did not process", async () => {
    let n = 0;
    global.fetch = async () => {
      n += 1;
      return n === 1
        ? reply(429, {}, { "retry-after": "0" })
        : reply(200, { data: { id: { note_id: "n" } } });
    };
    expect((await attioPost("/v2/notes", { data: {} })).data.id.note_id).toBe("n");
    expect(n).toBe(2);
  });

  it("never replays a write that failed with a 5xx or a timeout: OUTCOME_UNKNOWN", async () => {
    let n = 0;
    global.fetch = async () => {
      n += 1;
      return reply(500, { status_code: 500, message: "boom" });
    };
    const err = await failure(attioPost("/v2/tasks", { data: {} }));
    expect(n).toBe(1);
    expect(err.code).toBe("OUTCOME_UNKNOWN");
    expect(err.message).toMatch(/may or may not/);

    n = 0;
    global.fetch = async () => {
      n += 1;
      throw new Error("timeout");
    };
    expect((await failure(attioPost("/v2/notes", { data: {} }))).code).toBe("OUTCOME_UNKNOWN");
    expect(n).toBe(1);
  });

  it("maps auth, scope, not-found and validation errors with Attio's message", async () => {
    const cases = [
      [401, "AUTH_FAILED", /reconnect Attio/],
      [403, "SCOPE_MISSING", /Missing scope/],
      [404, "NOT_FOUND", /Attio refused: Missing scope/],
      [400, "BAD_INPUT", /Attio refused: Missing scope/],
    ];
    for (const [status, code, message] of cases) {
      global.fetch = async () =>
        reply(status, {
          status_code: status,
          type: "invalid_request_error",
          code: "x",
          message: "Missing scope note:read-write",
        });
      const err = await failure(attioGet("/v2/notes"));
      expect(err.code).toBe(code);
      expect(err.message).toMatch(message);
      expect(err.notFound).toBe(status === 404);
    }
  });
});
