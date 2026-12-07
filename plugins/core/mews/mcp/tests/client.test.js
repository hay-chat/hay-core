import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { OP } = require("./fixtures");
const { mockFetch } = require("./harness");
const { mews, mewsAll, redact } = require("../lib/client");

const CLIENT_TOKEN = process.env.MEWS_CLIENT_TOKEN;
const ACCESS_TOKEN = process.env.MEWS_ACCESS_TOKEN;

let logged;
beforeEach(() => {
  // Retries wait for real otherwise.
  vi.spyOn(globalThis, "setTimeout").mockImplementation((fn) => {
    fn();
    return 0;
  });
  logged = [];
  vi.spyOn(console, "error").mockImplementation((...args) => logged.push(args.map(String).join(" ")));
  vi.spyOn(console, "log").mockImplementation((...args) => logged.push(args.map(String).join(" ")));
});
afterEach(() => vi.restoreAllMocks());

describe("mews()", () => {
  it("POSTs to the documented address with the tokens and client name in the JSON body", async () => {
    const { calls } = mockFetch([{ method: "POST", path: OP("configuration/get"), reply: () => ({ Enterprise: {} }) }]);
    await mews("configuration/get", { EnterpriseId: "e1" });
    expect(calls[0].url.href).toBe("https://api.mews-demo.com/api/connector/v1/configuration/get");
    expect(calls[0].method).toBe("POST");
    expect(calls[0].init.headers["Content-Type"]).toBe("application/json");
    expect(calls[0].body).toEqual({
      ClientToken: CLIENT_TOKEN,
      AccessToken: ACCESS_TOKEN,
      Client: "Test Client 1.0.0",
      EnterpriseId: "e1",
    });
    // Nothing goes in headers or the URL.
    expect(JSON.stringify(calls[0].init.headers)).not.toContain(ACCESS_TOKEN);
    expect(calls[0].url.href).not.toContain(ACCESS_TOKEN);
  });

  it("refuses a platform address that is not a Mews API host", async () => {
    const before = process.env.MEWS_API_BASE;
    process.env.MEWS_API_BASE = "https://evil.example.com";
    const err = await mews("configuration/get").catch((e) => e);
    process.env.MEWS_API_BASE = before;
    expect(err.code).toBe("INTERNAL");
  });

  it("maps 401 to AUTH_FAILED with a reconnect hint", async () => {
    mockFetch([{ method: "POST", path: OP("configuration/get"), reply: () => ({ status: 401, body: { Message: "Invalid AccessToken." } }) }]);
    const err = await mews("configuration/get").catch((e) => e);
    expect(err.code).toBe("AUTH_FAILED");
    expect(err.message).toMatch(/reconnect/);
  });

  it("surfaces a 403 business-rule message as PROVIDER_REFUSED", async () => {
    mockFetch([{ method: "POST", path: OP("tasks/add"), reply: () => ({ status: 403, body: { Message: "Deadline is in the past.", RequestId: "r-1" } }) }]);
    const err = await mews("tasks/add", {}, { write: true }).catch((e) => e);
    expect(err.code).toBe("PROVIDER_REFUSED");
    expect(err.message).toContain("Deadline is in the past.");
    expect(err.details).toMatchObject({ operation: "tasks/add", status: 403, requestId: "r-1" });
  });

  it("never echoes the tokens or the request body, even when Mews quotes them back", async () => {
    mockFetch([
      {
        method: "POST",
        path: OP("customers/getAll"),
        reply: ({ init }) => ({
          status: 400,
          body: { Message: `Invalid request ${init.body} token ${ACCESS_TOKEN} / ${CLIENT_TOKEN}`, Details: init.body },
        }),
      },
    ]);
    const err = await mews("customers/getAll", { Emails: ["a@b.c"] }).catch((e) => e);
    expect(err.code).toBe("BAD_INPUT");
    const everything = JSON.stringify({ message: err.message, details: err.details }) + logged.join("\n");
    expect(everything).not.toContain(ACCESS_TOKEN);
    expect(everything).not.toContain(CLIENT_TOKEN);
    expect(everything).toContain("[redacted]");
  });

  it("does not log the body or the tokens on a network failure", async () => {
    global.fetch = async (_url, init) => {
      throw new Error(`socket hang up while sending ${init.body}`);
    };
    const err = await mews("configuration/get").catch((e) => e);
    expect(err.code).toBe("PROVIDER_DOWN");
    const everything = JSON.stringify({ message: err.message, details: err.details }) + logged.join("\n");
    expect(everything).not.toContain(ACCESS_TOKEN);
    expect(everything).not.toContain(CLIENT_TOKEN);
  });

  it("retries a read on 5xx and then succeeds", async () => {
    let n = 0;
    mockFetch([{ method: "POST", path: OP("configuration/get"), reply: () => (++n < 2 ? { status: 503, body: {} } : { ok: 1 }) }]);
    await expect(mews("configuration/get")).resolves.toEqual({ ok: 1 });
    expect(n).toBe(2);
  });

  it("never replays a write after a 5xx or timeout: OUTCOME_UNKNOWN", async () => {
    let n = 0;
    mockFetch([{ method: "POST", path: OP("reservations/add"), reply: () => (++n, { status: 500, body: {} }) }]);
    const err = await mews("reservations/add", {}, { write: true }).catch((e) => e);
    expect(err.code).toBe("OUTCOME_UNKNOWN");
    expect(n).toBe(1);

    let t = 0;
    global.fetch = async () => {
      t += 1;
      throw new Error("The operation was aborted due to timeout");
    };
    const timeout = await mews("tasks/add", {}, { write: true }).catch((e) => e);
    expect(timeout.code).toBe("OUTCOME_UNKNOWN");
    expect(t).toBe(1);
  });

  it("retries a write on 429 (never processed) and gives up as RATE_LIMITED", async () => {
    let n = 0;
    mockFetch([{ method: "POST", path: OP("tasks/add"), reply: () => (++n, { status: 429, body: {}, headers: { "Retry-After": "1" } }) }]);
    const err = await mews("tasks/add", {}, { write: true }).catch((e) => e);
    expect(err.code).toBe("RATE_LIMITED");
    expect(n).toBe(4);
  });

  it("maps 408 on a read to PROVIDER_DOWN after retries", async () => {
    mockFetch([{ method: "POST", path: OP("orderItems/getAll"), reply: () => ({ status: 408, body: { Message: "Timeout" } }) }]);
    const err = await mews("orderItems/getAll").catch((e) => e);
    expect(err.code).toBe("PROVIDER_DOWN");
  });
});

describe("mewsAll()", () => {
  it("follows the cursor until a short page", async () => {
    const { calls } = mockFetch([
      {
        method: "POST",
        path: OP("customers/getAll"),
        reply: ({ body }) =>
          body.Limitation.Cursor ? { Customers: [{ Id: "3" }], Cursor: "c2" } : { Customers: [{ Id: "1" }, { Id: "2" }], Cursor: "c1" },
      },
    ]);
    const items = await mewsAll("customers/getAll", {}, "Customers", { pageSize: 2 });
    expect(items.map((c) => c.Id)).toEqual(["1", "2", "3"]);
    expect(calls[1].body.Limitation).toEqual({ Count: 2, Cursor: "c1" });
  });
});

describe("redact()", () => {
  it("replaces every occurrence of each secret", () => {
    expect(redact("a SECRET1 b SECRET1", ["SECRET1"])).toBe("a [redacted] b [redacted]");
  });
});
