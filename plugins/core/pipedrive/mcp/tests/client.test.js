import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { pdGet, pdPost, PipedriveApiError } = require("../lib/client");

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
  process.env.PIPEDRIVE_API_BASE = "https://acme.pipedrive.com";
  process.env.PIPEDRIVE_ACCESS_TOKEN = "oauth-tok";
  delete process.env.PIPEDRIVE_API_TOKEN;
});

describe("pdRequest", () => {
  it("calls the company domain with the OAuth bearer token", async () => {
    let seen;
    global.fetch = async (url, init) => {
      seen = { url: String(url), init };
      return reply(200, { success: true, data: [] });
    };
    await pdGet("/api/v2/deals", { person_id: 1, status: ["open", "won"], empty: "" });
    expect(seen.url).toBe("https://acme.pipedrive.com/api/v2/deals?person_id=1&status=open%2Cwon");
    expect(seen.init.method).toBe("GET");
    expect(seen.init.headers).toEqual({
      Authorization: "Bearer oauth-tok",
      Accept: "application/json",
    });
  });

  it("sends a personal API token in the x-api-token header", async () => {
    delete process.env.PIPEDRIVE_ACCESS_TOKEN;
    process.env.PIPEDRIVE_API_TOKEN = "api-tok";
    let seen;
    global.fetch = async (url, init) => {
      seen = init;
      return reply(201, { success: true, data: { id: 1 } });
    };
    await pdPost("/api/v1/notes", { content: "<p>x</p>", person_id: 1 });
    expect(seen.headers).toEqual({
      "x-api-token": "api-tok",
      Accept: "application/json",
      "Content-Type": "application/json",
    });
    expect(JSON.parse(seen.body)).toEqual({ content: "<p>x</p>", person_id: 1 });
  });

  it("refuses to call without a company domain or credentials", async () => {
    let called = false;
    global.fetch = async () => {
      called = true;
      return reply(200, {});
    };
    delete process.env.PIPEDRIVE_ACCESS_TOKEN;
    const err = await failure(pdGet("/api/v2/deals"));
    expect(err.code).toBe("INTERNAL");
    expect(called).toBe(false);
  });

  it("retries a GET after a network error and a 5xx", async () => {
    let n = 0;
    global.fetch = async () => {
      n += 1;
      if (n === 1) throw new Error("socket hang up");
      if (n === 2) return reply(502, "<html>Bad gateway</html>");
      return reply(200, { success: true, data: { id: 1 } });
    };
    expect((await pdGet("/api/v2/persons/1")).data).toEqual({ id: 1 });
    expect(n).toBe(3);
  }, 10000);

  it("retries 429 using x-ratelimit-reset, then reports RATE_LIMITED", async () => {
    let n = 0;
    global.fetch = async () => {
      n += 1;
      return reply(
        429,
        { success: false, error: "Rate limit exceeded" },
        { "x-ratelimit-reset": "0.01" },
      );
    };
    const err = await failure(pdGet("/api/v2/persons/search", { term: "ana" }));
    expect(n).toBe(4);
    expect(err).toBeInstanceOf(PipedriveApiError);
    expect(err).toMatchObject({ code: "RATE_LIMITED", retryable: true, status: 429 });
    expect(err.message).toMatch(/daily API budget/);
  });

  it("retries a write only on 429, which Pipedrive did not process", async () => {
    let n = 0;
    global.fetch = async () => {
      n += 1;
      return n === 1
        ? reply(429, { success: false }, { "x-ratelimit-reset": "0.01" })
        : reply(201, { success: true, data: { id: 9 } });
    };
    expect((await pdPost("/api/v1/notes", { content: "x", person_id: 1 })).data.id).toBe(9);
    expect(n).toBe(2);
  });

  it("never replays a write that failed with a 5xx or a timeout: OUTCOME_UNKNOWN", async () => {
    let n = 0;
    global.fetch = async () => {
      n += 1;
      return reply(500, { success: false, error: "Internal error" });
    };
    const serverError = await failure(pdPost("/api/v2/deals", { title: "x" }));
    expect(serverError.code).toBe("OUTCOME_UNKNOWN");
    expect(serverError.message).toMatch(/may or may not/);
    expect(n).toBe(1);

    n = 0;
    global.fetch = async () => {
      n += 1;
      throw new Error("The operation was aborted due to timeout");
    };
    const timeout = await failure(pdPost("/api/v2/deals", { title: "x" }));
    expect(timeout.code).toBe("OUTCOME_UNKNOWN");
    expect(n).toBe(1);
  });

  it("maps 401 to reconnect instructions for OAuth and for API tokens", async () => {
    global.fetch = async () => reply(401, { success: false, error: "unauthorized access" });
    const oauth = await failure(pdGet("/api/v1/users/me"));
    expect(oauth).toMatchObject({ code: "AUTH_FAILED", retryable: false, status: 401 });
    expect(oauth.message).toMatch(/reconnect Pipedrive/);

    delete process.env.PIPEDRIVE_ACCESS_TOKEN;
    process.env.PIPEDRIVE_API_TOKEN = "api-tok";
    const token = await failure(pdGet("/api/v1/users/me"));
    expect(token.message).toMatch(/Personal preferences → API and save it/);
  });

  it("tells a permission 403 apart from Cloudflare's HTML block", async () => {
    global.fetch = async () =>
      reply(403, { success: false, error: "You do not have permission to view this person" });
    const forbidden = await failure(pdGet("/api/v2/persons/1"));
    expect(forbidden.code).toBe("SCOPE_MISSING");
    expect(forbidden.message).toMatch(/do not have permission to view this person/);

    global.fetch = async () =>
      reply(403, "<!DOCTYPE html><title>Access denied | Cloudflare</title>");
    const blocked = await failure(pdGet("/api/v2/persons/1"));
    expect(blocked).toMatchObject({ code: "RATE_LIMITED", retryable: true });
    expect(blocked.message).not.toMatch(/html/i);
  });

  it("relays Pipedrive's error and error_info, and flags 404s", async () => {
    global.fetch = async () =>
      reply(400, { success: false, error: "Validation failed", error_info: "title is required" });
    const bad = await failure(pdPost("/api/v2/deals", {}));
    expect(bad.code).toBe("BAD_INPUT");
    expect(bad.message).toBe("Pipedrive refused: Validation failed — title is required");

    global.fetch = async () =>
      reply(404, {
        success: false,
        error: "Entity was not found",
        error_info: "Object was not found.",
      });
    const missing = await failure(pdGet("/api/v2/deals/999"));
    expect(missing).toMatchObject({ code: "NOT_FOUND", notFound: true });

    global.fetch = async () => reply(402, { success: false, error: "Payment required" });
    expect((await failure(pdGet("/api/v2/deals"))).code).toBe("PROVIDER_REFUSED");
  });
});
