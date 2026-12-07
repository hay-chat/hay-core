/**
 * The Zoho Desk HTTP client: URL and headers, retries, and error mapping.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { zdApi, dataOf, ZohoDeskApiError } = require("../lib/client");

function reply(status, body, headers = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => headers[name.toLowerCase()] ?? null },
    text: async () => (body === null ? "" : typeof body === "string" ? body : JSON.stringify(body)),
  };
}

/** Run a call to completion while fake timers skip the retry back-off. */
async function settle(promise) {
  const outcome = promise.then(
    (value) => ({ value }),
    (error) => ({ error }),
  );
  await vi.runAllTimersAsync();
  return outcome;
}

beforeEach(() => {
  vi.useFakeTimers();
  process.env.ZOHO_DESK_URL = "https://desk.zoho.eu";
  process.env.ZOHO_DESK_ACCESS_TOKEN = "oauth-tok";
  delete process.env.ZOHO_DESK_ORG_ID;
});

afterEach(() => {
  vi.useRealTimers();
});

describe("zdApi", () => {
  it("calls the account's Zoho Desk host under /api/v1 with the Zoho-oauthtoken header", async () => {
    let seen;
    global.fetch = async (url, init) => {
      seen = { url: String(url), init };
      return reply(200, { data: [{ id: "1" }] });
    };
    const res = await zdApi("GET", "/contacts/search", {
      query: { email: "ana@acme.com", limit: 10, empty: "" },
    });
    expect(dataOf(res)).toEqual([{ id: "1" }]);
    expect(seen.url).toBe("https://desk.zoho.eu/api/v1/contacts/search?email=ana%40acme.com&limit=10");
    expect(seen.init.method).toBe("GET");
    expect(seen.init.headers).toEqual({
      Authorization: "Zoho-oauthtoken oauth-tok",
      Accept: "application/json",
    });
  });

  it("sends the orgId header when one is configured", async () => {
    process.env.ZOHO_DESK_ORG_ID = "2389290";
    let seen;
    global.fetch = async (url, init) => {
      seen = init;
      return reply(200, {});
    };
    await zdApi("PATCH", "/tickets/1", { body: { status: "Closed" } });
    expect(seen.headers.orgId).toBe("2389290");
    expect(seen.headers["Content-Type"]).toBe("application/json");
    expect(JSON.parse(seen.body)).toEqual({ status: "Closed" });
  });

  it("returns null for 204 No Content (an empty search)", async () => {
    global.fetch = async () => reply(204, null);
    const res = await zdApi("GET", "/tickets/search", { query: { ticketNumber: "9" } });
    expect(res).toBeNull();
    expect(dataOf(res)).toEqual([]);
  });

  it("refuses to call without a Zoho Desk address or token", async () => {
    let called = false;
    global.fetch = async () => {
      called = true;
      return reply(200, {});
    };
    delete process.env.ZOHO_DESK_ACCESS_TOKEN;
    const { error } = await settle(zdApi("GET", "/myinfo"));
    expect(error.code).toBe("INTERNAL");
    expect(called).toBe(false);
  });

  it("retries a GET after a network error and a 5xx", async () => {
    let n = 0;
    global.fetch = async () => {
      n += 1;
      if (n === 1) throw new Error("socket hang up");
      if (n === 2) return reply(502, "<html>bad gateway</html>");
      return reply(200, { data: [] });
    };
    const { value } = await settle(zdApi("GET", "/departments"));
    expect(value).toEqual({ data: [] });
    expect(n).toBe(3);
  });

  it("retries a 429 for writes too, honouring Retry-After", async () => {
    let n = 0;
    global.fetch = async () => {
      n += 1;
      if (n === 1) {
        return reply(429, { errorCode: "THRESHOLD_EXCEEDED" }, { "retry-after": "1" });
      }
      return reply(200, { id: "5" });
    };
    const { value } = await settle(zdApi("POST", "/tickets/1/comments", { body: { content: "x" } }));
    expect(value).toEqual({ id: "5" });
    expect(n).toBe(2);
  });

  it("gives up on a persistent 429 with RATE_LIMITED", async () => {
    let n = 0;
    global.fetch = async () => {
      n += 1;
      return reply(429, {
        errorCode: "TOO_MANY_REQUESTS",
        message: "The maximum number of Concurrent API Calls that can be made has been exceeded.",
      });
    };
    const { error } = await settle(zdApi("GET", "/tickets/1"));
    expect(error).toBeInstanceOf(ZohoDeskApiError);
    expect(error.code).toBe("RATE_LIMITED");
    expect(error.retryable).toBe(true);
    expect(error.message).toMatch(/limiting requests/);
    expect(n).toBe(4);
  });

  it("never retries a write after a 5xx or a network error: OUTCOME_UNKNOWN", async () => {
    let n = 0;
    global.fetch = async () => {
      n += 1;
      return reply(500, { errorCode: "INTERNAL_SERVER_ERROR" });
    };
    const { error } = await settle(zdApi("POST", "/tickets/1/sendReply", { body: { content: "x" } }));
    expect(error.code).toBe("OUTCOME_UNKNOWN");
    expect(error.message).toMatch(/may or may not have been made/);
    expect(n).toBe(1);

    n = 0;
    global.fetch = async () => {
      n += 1;
      throw new Error("timeout");
    };
    const second = await settle(zdApi("PATCH", "/tickets/1", { body: { status: "Closed" } }));
    expect(second.error.code).toBe("OUTCOME_UNKNOWN");
    expect(n).toBe(1);
  });

  it("maps an invalid token to AUTH_FAILED with a reconnect hint", async () => {
    global.fetch = async () =>
      reply(401, { errorCode: "INVALID_OAUTH", message: "The OauthToken is invalid or has expired." });
    const { error } = await settle(zdApi("GET", "/tickets/1"));
    expect(error.code).toBe("AUTH_FAILED");
    expect(error.message).toMatch(/reconnect Zoho Desk/);
    expect(error.message).not.toContain("oauth-tok");
  });

  it("maps a missing scope to SCOPE_MISSING and a forbidden action to PROVIDER_REFUSED", async () => {
    global.fetch = async () =>
      reply(403, { errorCode: "SCOPE_MISMATCH", message: "The OAuthToken does not contain the scope." });
    const scope = await settle(zdApi("GET", "/articles/search"));
    expect(scope.error.code).toBe("SCOPE_MISSING");
    expect(scope.error.details.zohoCode).toBe("SCOPE_MISMATCH");

    global.fetch = async () =>
      reply(403, { errorCode: "FORBIDDEN", message: "You are not authorized to access this resource." });
    const forbidden = await settle(zdApi("GET", "/tickets/1"));
    expect(forbidden.error.code).toBe("PROVIDER_REFUSED");
    expect(forbidden.error.message).toMatch(/hand off/);
  });

  it("maps 404 to NOT_FOUND and names the invalid fields of a 422", async () => {
    global.fetch = async () => reply(404, { errorCode: "URL_NOT_FOUND", message: "Not found" });
    const missing = await settle(zdApi("GET", "/tickets/9"));
    expect(missing.error.code).toBe("NOT_FOUND");

    global.fetch = async () =>
      reply(422, {
        errorCode: "INVALID_DATA",
        message: "The data does not comply to the validation restrictions defined.",
        errors: [{ fieldName: "/departmentId", errorType: "invalid" }],
      });
    const invalid = await settle(zdApi("POST", "/tickets", { body: {} }));
    expect(invalid.error.code).toBe("BAD_INPUT");
    expect(invalid.error.message).toContain("/departmentId invalid");
    expect(invalid.error.details.fields).toEqual(["/departmentId invalid"]);
  });
});
