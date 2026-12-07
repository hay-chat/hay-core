import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { zohoGet, zohoPost, zohoPut, ZohoApiError } = require("../lib/client");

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
  process.env.ZOHO_CRM_API_DOMAIN = "https://www.zohoapis.eu";
  process.env.ZOHO_CRM_ACCESS_TOKEN = "oauth-tok";
});

afterEach(() => {
  vi.useRealTimers();
});

describe("zohoRequest", () => {
  it("calls the account's API domain under /crm/v8 with the Zoho-oauthtoken header", async () => {
    let seen;
    global.fetch = async (url, init) => {
      seen = { url: String(url), init };
      return reply(200, { data: [] });
    };
    await zohoGet("/Contacts/search", {
      email: "ana@acme.com",
      fields: ["Email", "Phone"],
      empty: "",
    });
    expect(seen.url).toBe(
      "https://www.zohoapis.eu/crm/v8/Contacts/search?email=ana%40acme.com&fields=Email%2CPhone",
    );
    expect(seen.init.method).toBe("GET");
    expect(seen.init.headers).toEqual({
      Authorization: "Zoho-oauthtoken oauth-tok",
      Accept: "application/json",
    });
  });

  it("returns null for 204 No Content (an empty search)", async () => {
    global.fetch = async () => reply(204, null);
    expect(await zohoGet("/Leads/search", { email: "x@y.com" })).toBeNull();
  });

  it("wraps a write in { data: [record] } and returns the record's details", async () => {
    let seen;
    global.fetch = async (url, init) => {
      seen = init;
      return reply(201, {
        data: [
          { code: "SUCCESS", details: { id: "99" }, message: "record added", status: "success" },
        ],
      });
    };
    const details = await zohoPost("/Leads", { Last_Name: "Lima" });
    expect(details).toEqual({ id: "99" });
    expect(seen.method).toBe("POST");
    expect(JSON.parse(seen.body)).toEqual({ data: [{ Last_Name: "Lima" }] });
    expect(seen.headers["Content-Type"]).toBe("application/json");
  });

  it("refuses to call without an API domain or token", async () => {
    let called = false;
    global.fetch = async () => {
      called = true;
      return reply(200, {});
    };
    delete process.env.ZOHO_CRM_ACCESS_TOKEN;
    const { error } = await settle(zohoGet("/org"));
    expect(error.code).toBe("INTERNAL");
    expect(called).toBe(false);
  });

  it("retries a GET after a network error and a 5xx", async () => {
    let n = 0;
    global.fetch = async () => {
      n += 1;
      if (n === 1) throw new Error("socket hang up");
      if (n === 2) return reply(502, "<html>bad gateway</html>");
      return reply(200, { org: [] });
    };
    const { value } = await settle(zohoGet("/org"));
    expect(value).toEqual({ org: [] });
    expect(n).toBe(3);
  });

  it("retries a 429 for writes too, honouring Retry-After", async () => {
    let n = 0;
    global.fetch = async () => {
      n += 1;
      if (n === 1) return reply(429, { code: "TOO_MANY_REQUESTS" }, { "retry-after": "1" });
      return reply(201, { data: [{ status: "success", code: "SUCCESS", details: { id: "1" } }] });
    };
    const { value } = await settle(zohoPost("/Notes", { Note_Content: "x" }));
    expect(value).toEqual({ id: "1" });
    expect(n).toBe(2);
  });

  it("gives up on a persistent 429 with RATE_LIMITED", async () => {
    let n = 0;
    global.fetch = async () => {
      n += 1;
      return reply(429, {
        code: "TOO_MANY_REQUESTS",
        message: "too many requests",
        status: "error",
      });
    };
    const { error } = await settle(zohoGet("/org"));
    expect(error).toBeInstanceOf(ZohoApiError);
    expect(error.code).toBe("RATE_LIMITED");
    expect(error.retryable).toBe(true);
    expect(n).toBe(4);
  });

  it("never retries a write after a 5xx or a network error: OUTCOME_UNKNOWN", async () => {
    let n = 0;
    global.fetch = async () => {
      n += 1;
      return reply(500, { code: "INTERNAL_ERROR", status: "error" });
    };
    const { error } = await settle(zohoPost("/Deals", { Deal_Name: "x" }));
    expect(error.code).toBe("OUTCOME_UNKNOWN");
    expect(error.message).toMatch(/may or may not have been made/);
    expect(n).toBe(1);

    n = 0;
    global.fetch = async () => {
      n += 1;
      throw new Error("timeout");
    };
    const second = await settle(zohoPut("/Deals/1", { Stage: "x" }));
    expect(second.error.code).toBe("OUTCOME_UNKNOWN");
    expect(n).toBe(1);
  });

  it("maps an invalid token to AUTH_FAILED with a reconnect hint", async () => {
    global.fetch = async () =>
      reply(401, {
        code: "INVALID_TOKEN",
        details: {},
        message: "invalid oauth token",
        status: "error",
      });
    const { error } = await settle(zohoGet("/org"));
    expect(error.code).toBe("AUTH_FAILED");
    expect(error.message).toMatch(/reconnect Zoho CRM/);
    expect(error.message).not.toContain("oauth-tok");
  });

  it("maps a missing scope to SCOPE_MISSING", async () => {
    global.fetch = async () =>
      reply(401, {
        code: "OAUTH_SCOPE_MISMATCH",
        details: {},
        message: "invalid oauth scope",
        status: "error",
      });
    const { error } = await settle(zohoGet("/Leads/search", { email: "a@b.co" }));
    expect(error.code).toBe("SCOPE_MISSING");
    expect(error.details.zohoCode).toBe("OAUTH_SCOPE_MISMATCH");
  });

  it("maps 403 NO_PERMISSION to SCOPE_MISSING with a hand-off hint", async () => {
    global.fetch = async () =>
      reply(403, {
        code: "NO_PERMISSION",
        details: {},
        message: "permission denied",
        status: "error",
      });
    const { error } = await settle(zohoGet("/Deals/1"));
    expect(error.code).toBe("SCOPE_MISSING");
    expect(error.message).toMatch(/hand off/);
  });

  it("reads a failed record inside data[] (MANDATORY_NOT_FOUND names the field)", async () => {
    global.fetch = async () =>
      reply(400, {
        data: [
          {
            code: "MANDATORY_NOT_FOUND",
            details: { api_name: "Pipeline" },
            message: "required field not found",
            status: "error",
          },
        ],
      });
    const { error } = await settle(zohoPost("/Deals", { Deal_Name: "x" }));
    expect(error).toBeInstanceOf(ZohoApiError);
    expect(error.code).toBe("BAD_INPUT");
    expect(error.zohoCode).toBe("MANDATORY_NOT_FOUND");
    expect(error.details.field).toBe("Pipeline");
    expect(error.message).toBe(
      "Zoho CRM refused: required field not found, field Pipeline (MANDATORY_NOT_FOUND).",
    );
  });

  it("treats a 2xx with an error entry as a refusal (DUPLICATE_DATA)", async () => {
    global.fetch = async () =>
      reply(202, {
        data: [
          {
            code: "DUPLICATE_DATA",
            details: { api_name: "Email" },
            message: "duplicate data",
            status: "error",
          },
        ],
      });
    const { error } = await settle(zohoPost("/Leads", { Last_Name: "x" }));
    expect(error.code).toBe("PROVIDER_REFUSED");
    expect(error.zohoCode).toBe("DUPLICATE_DATA");
  });

  it("flags 404 as not found", async () => {
    global.fetch = async () => reply(404, { code: "INVALID_URL_PATTERN", status: "error" });
    const { error } = await settle(zohoGet("/Nope/1"));
    expect(error.code).toBe("NOT_FOUND");
    expect(error.notFound).toBe(true);
  });
});
