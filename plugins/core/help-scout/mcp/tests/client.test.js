import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { hsGet, hsWrite, docsGet, resetTokenCache, HelpScoutApiError } = require("../lib/client");
const { mockFetch, response } = require("./harness");

async function failure(promise) {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  throw new Error("expected the call to fail");
}

function sequence(replies) {
  let n = 0;
  const calls = [];
  global.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    const next = replies[Math.min(n, replies.length - 1)];
    n += 1;
    if (next instanceof Error) throw next;
    return response(next.status, next.body, next.headers);
  };
  return calls;
}

beforeEach(() => {
  for (const key of [
    "HELPSCOUT_ACCESS_TOKEN",
    "HELPSCOUT_APP_ID",
    "HELPSCOUT_APP_SECRET",
    "HELPSCOUT_DOCS_API_KEY",
  ]) {
    delete process.env[key];
  }
  process.env.HELPSCOUT_ACCESS_TOKEN = "tok";
  resetTokenCache();
});

describe("hsGet / hsWrite (OAuth token)", () => {
  it("sends the bearer token and drops empty query values", async () => {
    const calls = sequence([{ status: 200, body: { ok: true } }]);
    expect(await hsGet("/v2/conversations", { number: 12, status: "all", tag: "" })).toEqual({
      ok: true,
    });
    expect(calls[0].url).toBe("https://api.helpscout.net/v2/conversations?number=12&status=all");
    expect(calls[0].init.headers).toEqual({ Accept: "application/json", Authorization: "Bearer tok" });
  });

  it("refuses to call without any connection", async () => {
    delete process.env.HELPSCOUT_ACCESS_TOKEN;
    const calls = sequence([{ status: 200, body: {} }]);
    const err = await failure(hsGet("/v2/mailboxes"));
    expect(err.code).toBe("INTERNAL");
    expect(calls).toHaveLength(0);
  });

  it("returns the new resource id of a write and sends JSON", async () => {
    const calls = sequence([{ status: 201, body: null, headers: { "Resource-ID": "987" } }]);
    const out = await hsWrite("POST", "/v2/conversations/1/notes", { text: "<p>x</p>" });
    expect(out.resourceId).toBe("987");
    expect(calls[0].init.method).toBe("POST");
    expect(calls[0].init.headers["Content-Type"]).toBe("application/json");
    expect(JSON.parse(calls[0].init.body)).toEqual({ text: "<p>x</p>" });
  });

  it("retries a 429 after X-RateLimit-Retry-After, then reports RATE_LIMITED", async () => {
    const calls = sequence([
      { status: 429, body: { message: "Too many" }, headers: { "X-RateLimit-Retry-After": "0.01" } },
    ]);
    const err = await failure(hsGet("/v2/mailboxes"));
    expect(calls).toHaveLength(4);
    expect(err).toBeInstanceOf(HelpScoutApiError);
    expect(err).toMatchObject({ code: "RATE_LIMITED", retryable: true, status: 429 });
  });

  it("retries a write on 429 (not processed) and succeeds", async () => {
    const calls = sequence([
      { status: 429, body: {}, headers: { "X-RateLimit-Retry-After": "0.01" } },
      { status: 204, body: null },
    ]);
    await hsWrite("PATCH", "/v2/conversations/1", { op: "replace", path: "/status", value: "closed" });
    expect(calls).toHaveLength(2);
  });

  it("retries a GET on 5xx", async () => {
    const calls = sequence([{ status: 503, body: "" }, { status: 200, body: { ok: 1 } }]);
    expect(await hsGet("/v2/mailboxes")).toEqual({ ok: 1 });
    expect(calls).toHaveLength(2);
  }, 10000);

  it("never replays a write after a 5xx or a timeout: OUTCOME_UNKNOWN", async () => {
    let calls = sequence([{ status: 500, body: { message: "boom" } }]);
    const fiveHundred = await failure(hsWrite("POST", "/v2/conversations", {}));
    expect(fiveHundred.code).toBe("OUTCOME_UNKNOWN");
    expect(calls).toHaveLength(1);

    calls = sequence([new Error("The operation was aborted due to timeout")]);
    const timeout = await failure(hsWrite("POST", "/v2/conversations", {}));
    expect(timeout.code).toBe("OUTCOME_UNKNOWN");
    expect(timeout.message).toMatch(/unknown whether the change was made/);
    expect(calls).toHaveLength(1);
  });

  it("maps 401 and 403 to reconnect / permission instructions without retrying", async () => {
    const calls = sequence([{ status: 401, body: { message: "Unauthorized" } }]);
    const unauthorized = await failure(hsGet("/v2/mailboxes"));
    expect(unauthorized).toMatchObject({ code: "AUTH_FAILED", retryable: false, status: 401 });
    expect(unauthorized.message).toMatch(/reconnect Help Scout/);
    expect(calls).toHaveLength(1);

    sequence([{ status: 403, body: { message: "Forbidden" } }]);
    const forbidden = await failure(hsGet("/v2/mailboxes"));
    expect(forbidden.code).toBe("SCOPE_MISSING");
    expect(forbidden.message).toMatch(/not allowed/);
  });

  it("relays Help Scout's validation errors and flags 404 as not found", async () => {
    sequence([
      {
        status: 400,
        body: {
          logRef: "abc",
          message: "Bad request",
          _embedded: { errors: [{ path: "mailboxId", message: "must not be null" }] },
        },
      },
    ]);
    const bad = await failure(hsWrite("POST", "/v2/conversations", {}));
    expect(bad.code).toBe("BAD_INPUT");
    expect(bad.message).toBe("Help Scout refused: Bad request — mailboxId: must not be null");

    sequence([{ status: 404, body: "" }]);
    const missing = await failure(hsGet("/v2/conversations/9"));
    expect(missing).toMatchObject({ code: "NOT_FOUND", notFound: true });
  });

  it("maps 412 (thread limit / locked) to PRECONDITION with a next step", async () => {
    sequence([{ status: 412, body: { message: "Precondition failed" } }]);
    const err = await failure(hsWrite("POST", "/v2/conversations/1/reply", {}));
    expect(err.code).toBe("PRECONDITION");
    expect(err.message).toMatch(/helpscout_create_conversation/);
  });

  it("does not pass an HTML error page on to the agent", async () => {
    sequence([{ status: 502, body: "<!DOCTYPE html><html>…</html>" }]);
    const err = await failure(hsWrite("PUT", "/v2/conversations/1/tags", { tags: [] }));
    expect(err.message).toBe("Help Scout answered HTTP 502.");
  });
});

describe("own-app mode (client credentials)", () => {
  beforeEach(() => {
    delete process.env.HELPSCOUT_ACCESS_TOKEN;
    process.env.HELPSCOUT_APP_ID = "app-id";
    process.env.HELPSCOUT_APP_SECRET = "app-secret";
  });

  it("mints a token once (form-encoded) and reuses it", async () => {
    const { calls } = mockFetch([
      {
        method: "POST",
        path: "/v2/oauth2/token",
        reply: () => ({ access_token: "minted", expires_in: 172800 }),
      },
      { path: "/v2/mailboxes", reply: () => ({ _embedded: { mailboxes: [] } }) },
    ]);
    await hsGet("/v2/mailboxes");
    await hsGet("/v2/mailboxes");
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "POST /v2/oauth2/token",
      "GET /v2/mailboxes",
      "GET /v2/mailboxes",
    ]);
    expect(calls[0].init.headers["Content-Type"]).toBe("application/x-www-form-urlencoded");
    expect(Object.fromEntries(new URLSearchParams(calls[0].body))).toEqual({
      grant_type: "client_credentials",
      client_id: "app-id",
      client_secret: "app-secret",
    });
    expect(calls[1].init.headers.Authorization).toBe("Bearer minted");
  });

  it("mints a new token once when Help Scout answers 401", async () => {
    let minted = 0;
    let served = 0;
    mockFetch([
      {
        method: "POST",
        path: "/v2/oauth2/token",
        reply: () => ({ access_token: `t${++minted}`, expires_in: 172800 }),
      },
      {
        path: "/v2/mailboxes",
        reply: (ctx) => {
          served += 1;
          return ctx.init.headers.Authorization === "Bearer t1"
            ? { status: 401, body: { message: "expired" } }
            : { ok: true };
        },
      },
    ]);
    expect(await hsGet("/v2/mailboxes")).toEqual({ ok: true });
    expect(minted).toBe(2);
    expect(served).toBe(2);
  });

  it("reports wrong app credentials as AUTH_FAILED", async () => {
    mockFetch([
      {
        method: "POST",
        path: "/v2/oauth2/token",
        reply: () => ({ status: 401, body: { error: "invalid_client" } }),
      },
    ]);
    const err = await failure(hsGet("/v2/mailboxes"));
    expect(err.code).toBe("AUTH_FAILED");
    expect(err.message).toMatch(/App ID or App Secret/);
  });
});

describe("docsGet", () => {
  it("uses the Docs API key as the Basic-auth username", async () => {
    process.env.HELPSCOUT_DOCS_API_KEY = "docs-key";
    const calls = sequence([{ status: 200, body: { articles: { items: [] } } }]);
    await docsGet("/v1/search/articles", { query: "refund" });
    expect(calls[0].url).toBe("https://docsapi.helpscout.net/v1/search/articles?query=refund");
    expect(calls[0].init.headers.Authorization).toBe(
      `Basic ${Buffer.from("docs-key:X").toString("base64")}`,
    );
  });

  it("refuses without a Docs API key and maps a rejected key", async () => {
    const calls = sequence([{ status: 401, body: { code: 401, error: "Unauthorized" } }]);
    expect((await failure(docsGet("/v1/collections"))).code).toBe("PRECONDITION");
    expect(calls).toHaveLength(0);

    process.env.HELPSCOUT_DOCS_API_KEY = "bad";
    const err = await failure(docsGet("/v1/collections"));
    expect(err.code).toBe("AUTH_FAILED");
    expect(err.message).toMatch(/Docs API key/);
  });
});
