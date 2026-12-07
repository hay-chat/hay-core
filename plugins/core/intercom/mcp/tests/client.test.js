import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { intercom, IntercomApiError } = require("../lib/client");
const { response } = require("./harness");

async function failure(promise) {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  throw new Error("expected the call to fail");
}

const soon = () => ({ "x-ratelimit-reset": String((Date.now() + 10) / 1000) });

beforeEach(() => {
  process.env.INTERCOM_ACCESS_TOKEN = "tok";
  delete process.env.INTERCOM_REGION;
});

describe("intercom()", () => {
  it("sends the bearer token, the API version and a JSON body to the US host", async () => {
    let seen;
    global.fetch = async (url, init) => {
      seen = { url: String(url), init };
      return response(200, { type: "list", data: [] });
    };
    await intercom("POST", "/contacts/search", {
      body: { query: { field: "email" } },
      query: { a: "" },
    });
    expect(seen.url).toBe("https://api.intercom.io/contacts/search");
    expect(seen.init.method).toBe("POST");
    expect(seen.init.headers).toEqual({
      Authorization: "Bearer tok",
      Accept: "application/json",
      "Intercom-Version": "2.18",
      "Content-Type": "application/json",
    });
    expect(JSON.parse(seen.init.body)).toEqual({ query: { field: "email" } });
  });

  it("uses the regional host for EU and AU workspaces", async () => {
    const urls = [];
    global.fetch = async (url) => {
      urls.push(String(url));
      return response(200, {});
    };
    process.env.INTERCOM_REGION = "eu";
    await intercom("GET", "/me");
    process.env.INTERCOM_REGION = "AU";
    await intercom("GET", "/me");
    expect(urls).toEqual(["https://api.eu.intercom.io/me", "https://api.au.intercom.io/me"]);
  });

  it("refuses to call without a token", async () => {
    let called = false;
    global.fetch = async () => {
      called = true;
      return response(200, {});
    };
    delete process.env.INTERCOM_ACCESS_TOKEN;
    expect((await failure(intercom("GET", "/me"))).code).toBe("INTERNAL");
    expect(called).toBe(false);
  });

  it("retries a GET that failed with a 5xx", async () => {
    let n = 0;
    global.fetch = async () => {
      n += 1;
      return n === 1 ? response(503, {}) : response(200, { id: "1" });
    };
    expect(await intercom("GET", "/me")).toEqual({ id: "1" });
    expect(n).toBe(2);
  }, 10000);

  it("never replays a write after a 5xx or a network error: OUTCOME_UNKNOWN", async () => {
    let n = 0;
    global.fetch = async () => {
      n += 1;
      return response(500, {});
    };
    const err = await failure(intercom("POST", "/conversations/1/reply", { body: {} }));
    expect(err).toMatchObject({ code: "OUTCOME_UNKNOWN", status: 500 });
    expect(err.message).toMatch(/may or may not have been applied/);
    expect(n).toBe(1);

    n = 0;
    global.fetch = async () => {
      n += 1;
      throw new Error("socket hang up");
    };
    expect((await failure(intercom("POST", "/conversations", { body: {} }))).code).toBe(
      "OUTCOME_UNKNOWN",
    );
    expect(n).toBe(1);
  });

  it("retries a 429 (any method) until X-RateLimit-Reset, then reports RATE_LIMITED", async () => {
    let n = 0;
    global.fetch = async () => {
      n += 1;
      return response(
        429,
        {
          type: "error.list",
          errors: [{ code: "rate_limit_exceeded", message: "Exceeded rate limit" }],
        },
        soon(),
      );
    };
    const err = await failure(intercom("POST", "/conversations/1/tags", { body: {} }));
    expect(n).toBe(4);
    expect(err).toBeInstanceOf(IntercomApiError);
    expect(err).toMatchObject({ code: "RATE_LIMITED", retryable: true, status: 429 });
  }, 10000);

  it("maps 401 to a reconnect instruction and 403 to the missing permission", async () => {
    let n = 0;
    global.fetch = async () => {
      n += 1;
      return response(401, {
        type: "error.list",
        errors: [{ code: "unauthorized", message: "Access Token Invalid" }],
      });
    };
    const unauthorized = await failure(intercom("GET", "/me"));
    expect(unauthorized).toMatchObject({ code: "AUTH_FAILED", providerCode: "unauthorized" });
    expect(unauthorized.message).toMatch(/reconnect Intercom/);
    expect(n).toBe(1);

    global.fetch = async () =>
      response(403, {
        type: "error.list",
        errors: [
          { code: "action_forbidden", data: { required_permissions: ["write_conversations"] } },
        ],
      });
    const forbidden = await failure(intercom("POST", "/conversations/1/parts", { body: {} }));
    expect(forbidden.code).toBe("SCOPE_MISSING");
    expect(forbidden.message).toMatch(/It needs: write_conversations/);
  });

  it("relays Intercom's error messages and hides HTML error pages", async () => {
    global.fetch = async () =>
      response(400, {
        type: "error.list",
        errors: [{ code: "parameter_invalid", message: "Phrase is too long" }],
      });
    const err = await failure(intercom("GET", "/articles/search"));
    expect(err).toMatchObject({
      code: "BAD_INPUT",
      message: "Intercom refused: Phrase is too long",
    });

    global.fetch = async () => ({
      ok: false,
      status: 404,
      headers: { get: () => null },
      text: async () => "<!DOCTYPE html><html></html>",
    });
    expect((await failure(intercom("GET", "/nope"))).message).toBe("Intercom answered HTTP 404.");
  });
});
