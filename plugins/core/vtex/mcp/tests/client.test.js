import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
require("./harness"); // sets the VTEX_* env
const { vtexApi } = require("../lib/client");

function reply(status, body, headers = {}) {
  const text = body === undefined ? "" : typeof body === "string" ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => headers[name.toLowerCase()] ?? null },
    text: async () => text,
  };
}

function timeoutError() {
  const err = new Error("The operation was aborted due to timeout");
  err.name = "TimeoutError";
  return err;
}

async function rejection(promise) {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  throw new Error("expected a rejection");
}

describe("vtexApi", () => {
  it("sends the app key and token headers to the account host", async () => {
    let seen;
    global.fetch = async (url, init) => {
      seen = { url: String(url), init };
      return reply(200, { ok: true });
    };
    expect(
      await vtexApi("GET", "/api/oms/pvt/orders", { query: { q: "a@b.com", page: 1 } }),
    ).toEqual({
      ok: true,
    });
    expect(seen.url).toBe(
      "https://mystore.vtexcommercestable.com.br/api/oms/pvt/orders?q=a%40b.com&page=1",
    );
    expect(seen.init.headers["X-VTEX-API-AppKey"]).toBe("vtexappkey-mystore-TEST");
    expect(seen.init.headers["X-VTEX-API-AppToken"]).toBe("token-test");
  });

  it("retries a 429 for a write, honouring Retry-After", async () => {
    let n = 0;
    global.fetch = async () => {
      n += 1;
      return n === 1 ? reply(429, "", { "retry-after": "0" }) : reply(200, "");
    };
    expect(await vtexApi("POST", "/api/oms/pvt/orders/1-01/interactions", { body: {} })).toBeNull();
    expect(n).toBe(2);
  });

  it("gives up with RATE_LIMITED after repeated 429s", async () => {
    let n = 0;
    global.fetch = async () => {
      n += 1;
      return reply(429, "", { "retry-after": "0" });
    };
    const err = await rejection(vtexApi("GET", "/api/oms/pvt/orders"));
    expect(err.code).toBe("RATE_LIMITED");
    expect(err.retryable).toBe(true);
    expect(n).toBe(3);
  });

  it("retries a GET on 5xx", async () => {
    let n = 0;
    global.fetch = async () => {
      n += 1;
      return n === 1 ? reply(503, "down") : reply(200, { orderId: "1-01" });
    };
    expect(await vtexApi("GET", "/api/oms/pvt/orders/1-01")).toEqual({ orderId: "1-01" });
    expect(n).toBe(2);
  }, 10000);

  it("never retries a POST on 5xx or timeout: OUTCOME_UNKNOWN", async () => {
    let n = 0;
    global.fetch = async () => {
      n += 1;
      return reply(500, { error: { message: "boom" } });
    };
    const err = await rejection(vtexApi("POST", "/api/oms/pvt/orders/1-01/cancel", { body: {} }));
    expect(err.code).toBe("OUTCOME_UNKNOWN");
    expect(n).toBe(1);

    n = 0;
    global.fetch = async () => {
      n += 1;
      throw timeoutError();
    };
    const timeout = await rejection(
      vtexApi("POST", "/api/oms/pvt/orders/1-01/cancel", { body: {} }),
    );
    expect(timeout.code).toBe("OUTCOME_UNKNOWN");
    expect(n).toBe(1);
  });

  it("maps 401 to AUTH_FAILED and 403 to SCOPE_MISSING", async () => {
    global.fetch = async () => reply(401, "Unauthorized");
    expect((await rejection(vtexApi("GET", "/api/oms/pvt/orders"))).code).toBe("AUTH_FAILED");
    global.fetch = async () => reply(403, { Message: "Forbidden" });
    const err = await rejection(vtexApi("GET", "/api/oms/pvt/orders"));
    expect(err.code).toBe("SCOPE_MISSING");
    expect(err.message).toMatch(/License Manager/);
  });

  it("pulls the human message out of a VTEX error body", async () => {
    global.fetch = async () => reply(400, { error: { code: "1", message: "Invalid order id" } });
    const err = await rejection(vtexApi("GET", "/api/oms/pvt/orders/x"));
    expect(err.code).toBe("BAD_INPUT");
    expect(err.message).toMatch(/Invalid order id/);
  });

  it("refuses to run without credentials", async () => {
    const saved = process.env.VTEX_APP_TOKEN;
    delete process.env.VTEX_APP_TOKEN;
    try {
      expect((await rejection(vtexApi("GET", "/x"))).code).toBe("INTERNAL");
    } finally {
      process.env.VTEX_APP_TOKEN = saved;
    }
  });
});
