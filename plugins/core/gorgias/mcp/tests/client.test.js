/**
 * The shared request helper: auth header, retries and how failures are coded.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { gorgias, GorgiasApiError } = require("../lib/client");

function reply(status, body, headers = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => headers[name.toLowerCase()] ?? null },
    text: async () =>
      body === undefined ? "" : typeof body === "string" ? body : JSON.stringify(body),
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
  process.env.GORGIAS_SUBDOMAIN = "acme";
  process.env.GORGIAS_AUTHORIZATION = "Basic dGVzdA==";
});

describe("gorgias()", () => {
  it("calls the account's subdomain with the Authorization header and query", async () => {
    let seen;
    global.fetch = async (url, init) => {
      seen = { url: String(url), init };
      return reply(200, { data: [] });
    };
    expect(
      await gorgias("GET", "/api/customers", { query: { email: "a@b.co", cursor: "" } }),
    ).toEqual({
      data: [],
    });
    expect(seen.url).toBe("https://acme.gorgias.com/api/customers?email=a%40b.co");
    expect(seen.init.headers).toEqual({
      Authorization: "Basic dGVzdA==",
      Accept: "application/json",
    });
  });

  it("sends a JSON body and reads a 204 as null", async () => {
    let seen;
    global.fetch = async (url, init) => {
      seen = init;
      return reply(204);
    };
    expect(await gorgias("POST", "/api/tickets/1/tags", { body: { names: ["vip"] } })).toBeNull();
    expect(seen.headers["Content-Type"]).toBe("application/json");
    expect(JSON.parse(seen.body)).toEqual({ names: ["vip"] });
  });

  it("refuses to call without a subdomain or credentials", async () => {
    let called = false;
    global.fetch = async () => {
      called = true;
      return reply(200, {});
    };
    delete process.env.GORGIAS_AUTHORIZATION;
    const err = await failure(gorgias("GET", "/api/users/0"));
    expect(err.code).toBe("INTERNAL");
    expect(called).toBe(false);
  });

  it("maps 401 to AUTH_FAILED with a reconnect instruction", async () => {
    global.fetch = async () => reply(401, { error: { msg: "Unauthorized" } });
    const err = await failure(gorgias("GET", "/api/users/0"));
    expect(err).toBeInstanceOf(GorgiasApiError);
    expect(err).toMatchObject({ code: "AUTH_FAILED", retryable: false, status: 401 });
    expect(err.message).toMatch(/reconnect Gorgias/);
  });

  it("maps 403 to SCOPE_MISSING", async () => {
    global.fetch = async () => reply(403, {});
    const err = await failure(gorgias("PUT", "/api/tickets/1", { body: {} }));
    expect(err.code).toBe("SCOPE_MISSING");
  });

  it("relays the field errors of a 400", async () => {
    global.fetch = async () =>
      reply(400, {
        error: {
          msg: "Invalid data",
          data: { subject: ["Too long."], messages: { 0: { channel: ["Unknown."] } } },
        },
      });
    const err = await failure(gorgias("POST", "/api/tickets", { body: {} }));
    expect(err.code).toBe("BAD_INPUT");
    expect(err.message).toBe(
      "Gorgias refused: Invalid data — subject: Too long.; messages.0.channel: Unknown.",
    );
  });

  it("retries a 429 after Retry-After, then reports RATE_LIMITED", async () => {
    let n = 0;
    global.fetch = async () => {
      n += 1;
      return reply(429, {}, { "retry-after": "0.01" });
    };
    const err = await failure(gorgias("POST", "/api/tickets/1/messages", { body: {} }));
    expect(n).toBe(4);
    expect(err).toMatchObject({ code: "RATE_LIMITED", retryable: true });
  });

  it("succeeds when a 429 clears", async () => {
    let n = 0;
    global.fetch = async () => {
      n += 1;
      return n === 1 ? reply(429, {}, { "retry-after": "0.01" }) : reply(200, { id: 1 });
    };
    expect(await gorgias("GET", "/api/users/0")).toEqual({ id: 1 });
    expect(n).toBe(2);
  });

  it("retries a GET on 5xx", async () => {
    let n = 0;
    global.fetch = async () => {
      n += 1;
      return n === 1 ? reply(502, "<html>bad gateway</html>") : reply(200, { id: 1 });
    };
    expect(await gorgias("GET", "/api/tickets/1")).toEqual({ id: 1 });
    expect(n).toBe(2);
  }, 10000);

  it("never replays a write after a 5xx: OUTCOME_UNKNOWN", async () => {
    let n = 0;
    global.fetch = async () => {
      n += 1;
      return reply(500, {});
    };
    const err = await failure(gorgias("POST", "/api/tickets", { body: {} }));
    expect(n).toBe(1);
    expect(err.code).toBe("OUTCOME_UNKNOWN");
    expect(err.message).toMatch(/may or may not have been saved/);
  });

  it("never replays a write after a network error", async () => {
    let n = 0;
    global.fetch = async () => {
      n += 1;
      throw new Error("socket hang up");
    };
    const err = await failure(gorgias("PUT", "/api/tickets/1", { body: {} }));
    expect(n).toBe(1);
    expect(err.code).toBe("OUTCOME_UNKNOWN");
  });

  it("maps 404 to NOT_FOUND", async () => {
    global.fetch = async () => reply(404, { error: "Not found" });
    const err = await failure(gorgias("GET", "/api/tickets/9"));
    expect(err).toMatchObject({ code: "NOT_FOUND", status: 404 });
  });
});
