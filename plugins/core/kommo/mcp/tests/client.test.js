import { describe, it, expect, beforeEach, vi, afterEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { kommoGet, kommoPost, kommoPatch } = require("../lib/client");
const { response } = require("./harness");

async function failure(promise) {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  throw new Error("expected the call to fail");
}

beforeEach(() => {
  process.env.KOMMO_API_BASE = "https://acme.kommo.com";
  process.env.KOMMO_ACCESS_TOKEN = "long-lived";
  vi.useFakeTimers({ toFake: ["setTimeout"] });
});
afterEach(() => vi.useRealTimers());

/** Run a request while fast-forwarding the retry sleeps. */
async function run(promise) {
  const settled = promise.then(
    (value) => ({ value }),
    (error) => ({ error }),
  );
  for (let i = 0; i < 10; i += 1) await vi.advanceTimersByTimeAsync(5000);
  const out = await settled;
  if (out.error) throw out.error;
  return out.value;
}

describe("kommoRequest", () => {
  it("calls the account subdomain with the bearer token and repeated filter params", async () => {
    let seen;
    global.fetch = async (url, init) => {
      seen = { url: String(url), init };
      return response(200, { _embedded: { leads: [] } });
    };
    await kommoGet("/api/v4/leads", { "filter[id][]": [1, 2], with: "contacts", empty: "" });
    expect(seen.url).toBe(
      "https://acme.kommo.com/api/v4/leads?filter%5Bid%5D%5B%5D=1&filter%5Bid%5D%5B%5D=2&with=contacts",
    );
    expect(seen.init.headers).toEqual({
      Authorization: "Bearer long-lived",
      Accept: "application/json",
    });
  });

  it("sends JSON bodies on writes", async () => {
    let seen;
    global.fetch = async (url, init) => {
      seen = init;
      return response(200, { id: 1 });
    };
    await kommoPatch("/api/v4/leads/1", { status_id: 142 });
    expect(seen.method).toBe("PATCH");
    expect(seen.headers["Content-Type"]).toBe("application/json");
    expect(JSON.parse(seen.body)).toEqual({ status_id: 142 });
  });

  it("reads 204 No Content as null", async () => {
    global.fetch = async () => response(204, null);
    expect(await kommoGet("/api/v4/contacts", { query: "nobody" })).toBeNull();
  });

  it("refuses to call without a subdomain or token", async () => {
    let called = false;
    global.fetch = async () => {
      called = true;
      return response(200, {});
    };
    delete process.env.KOMMO_ACCESS_TOKEN;
    const err = await failure(kommoGet("/api/v4/account"));
    expect(err.code).toBe("INTERNAL");
    expect(called).toBe(false);
  });

  it("maps 401 to an auth error that says to generate a new token", async () => {
    global.fetch = async () =>
      response(401, {
        title: "Unauthorized",
        status: 401,
        detail: "Invalid user name or password",
      });
    const err = await failure(kommoGet("/api/v4/account"));
    expect(err.code).toBe("AUTH_FAILED");
    expect(err.message).toMatch(/new long-lived token/);
  });

  it("maps 402 to an unpaid-account message", async () => {
    global.fetch = async () => response(402, { title: "Payment Required", status: 402 });
    const err = await failure(kommoGet("/api/v4/account"));
    expect(err.message).toMatch(/not paid/);
  });

  it("surfaces validation errors from a 400", async () => {
    global.fetch = async () =>
      response(400, {
        "validation-errors": [
          {
            request_id: "0",
            errors: [
              { code: "FieldMissing", path: "complete_till", detail: "This field is missing." },
            ],
          },
        ],
        title: "Bad Request",
        status: 400,
        detail: "Request validation failed",
      });
    const err = await failure(kommoPost("/api/v4/tasks", [{}]));
    expect(err.code).toBe("BAD_INPUT");
    expect(err.message).toBe("Kommo refused: complete_till: This field is missing.");
  });

  it("marks 404 as not found", async () => {
    global.fetch = async () => response(404, { title: "Not Found", status: 404 });
    const err = await failure(kommoGet("/api/v4/contacts/9"));
    expect(err.code).toBe("NOT_FOUND");
    expect(err.notFound).toBe(true);
  });

  it("retries 429 for any method, then succeeds", async () => {
    let n = 0;
    global.fetch = async () => {
      n += 1;
      return n === 1 ? response(429, "") : response(200, { _embedded: { notes: [{ id: 1 }] } });
    };
    const res = await run(kommoPost("/api/v4/leads/notes", [{ entity_id: 1 }]));
    expect(res._embedded.notes[0].id).toBe(1);
    expect(n).toBe(2);
  });

  it("gives up on 429 after three retries with a rate-limit error", async () => {
    let n = 0;
    global.fetch = async () => {
      n += 1;
      return response(429, "");
    };
    const err = await run(kommoGet("/api/v4/account")).catch((e) => e);
    expect(err.code).toBe("RATE_LIMITED");
    expect(n).toBe(4);
  });

  it("retries a GET after a network error and a 5xx", async () => {
    let n = 0;
    global.fetch = async () => {
      n += 1;
      if (n === 1) throw new Error("socket hang up");
      if (n === 2) return response(502, "");
      return response(200, { id: 1 });
    };
    expect(await run(kommoGet("/api/v4/account"))).toEqual({ id: 1 });
    expect(n).toBe(3);
  });

  it("never replays a write after a 5xx or a network error", async () => {
    let n = 0;
    global.fetch = async () => {
      n += 1;
      return response(500, "");
    };
    const err = await failure(kommoPost("/api/v4/leads", [{ name: "x" }]));
    expect(err.code).toBe("OUTCOME_UNKNOWN");
    expect(n).toBe(1);

    n = 0;
    global.fetch = async () => {
      n += 1;
      throw new Error("ECONNRESET");
    };
    const net = await failure(kommoPost("/api/v4/leads", [{ name: "x" }]));
    expect(net.code).toBe("OUTCOME_UNKNOWN");
    expect(n).toBe(1);
  });
});
