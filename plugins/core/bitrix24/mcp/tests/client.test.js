import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { WEBHOOK, SECRET, response } = require("./harness");
const { bitrix, redact } = require("../lib/client");

/** fetch stub replaying `replies` in order (a function throws, an array is [status, body]). */
function sequence(replies) {
  const seen = [];
  global.fetch = async (url, init) => {
    seen.push({ url: String(url), init });
    const next = replies[Math.min(seen.length - 1, replies.length - 1)];
    if (typeof next === "function") return next();
    return response(next[0], next[1]);
  };
  return seen;
}

const caught = async (promise) => {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  throw new Error("expected a rejection");
};

describe("bitrix", () => {
  it("POSTs JSON to <webhook>/<method> and returns the body", async () => {
    const seen = sequence([[200, { result: { ID: "1" }, time: {} }]]);
    const body = await bitrix("crm.contact.get", { id: 1 });
    expect(body.result).toEqual({ ID: "1" });
    expect(seen[0].url).toBe(`${WEBHOOK}/crm.contact.get`);
    expect(seen[0].init.method).toBe("POST");
    expect(JSON.parse(seen[0].init.body)).toEqual({ id: 1 });
  });

  it("retries a read after a network error", async () => {
    const seen = sequence([
      () => {
        throw new Error("socket hang up");
      },
      [200, { result: [] }],
    ]);
    expect((await bitrix("crm.status.list", {})).result).toEqual([]);
    expect(seen).toHaveLength(2);
  });

  it("never replays a write after a network error, and keeps the webhook out of the error", async () => {
    const seen = sequence([
      () => {
        throw new Error(`request to ${WEBHOOK}/crm.lead.add failed, reason: ECONNRESET`);
      },
    ]);
    const err = await caught(bitrix("crm.lead.add", { fields: {} }));
    expect(seen).toHaveLength(1);
    expect(err.code).toBe("OUTCOME_UNKNOWN");
    const shown = JSON.stringify(err.toJSON());
    expect(shown).not.toContain(SECRET);
    expect(shown).toContain("[redacted]");
  });

  it("retries QUERY_LIMIT_EXCEEDED for any method (the method never ran)", async () => {
    const seen = sequence([
      [503, { error: "QUERY_LIMIT_EXCEEDED", error_description: "Too many requests" }],
      [200, { result: 42 }],
    ]);
    expect((await bitrix("crm.lead.add", { fields: {} })).result).toBe(42);
    expect(seen).toHaveLength(2);
  });

  it("maps OPERATION_TIME_LIMIT to RATE_LIMITED without retrying", async () => {
    const seen = sequence([[429, { error: "OPERATION_TIME_LIMIT", error_description: "Method is blocked" }]]);
    const err = await caught(bitrix("crm.item.list", {}));
    expect(err.code).toBe("RATE_LIMITED");
    expect(err.retryable).toBe(true);
    expect(seen).toHaveLength(1);
  });

  it("maps a rejected webhook to AUTH_FAILED", async () => {
    sequence([[401, { error: "INVALID_CREDENTIALS", error_description: "Invalid request credentials" }]]);
    const err = await caught(bitrix("crm.contact.get", { id: 1 }));
    expect(err.code).toBe("AUTH_FAILED");
    expect(err.message).toMatch(/reconnect Bitrix24/);
  });

  it("maps a missing CRM permission to SCOPE_MISSING", async () => {
    sequence([[401, { error: "insufficient_scope", error_description: "The request requires higher privileges" }]]);
    expect((await caught(bitrix("crm.contact.get", { id: 1 }))).code).toBe("SCOPE_MISSING");
    sequence([[400, { error: "", error_description: "Access denied." }]]);
    expect((await caught(bitrix("crm.contact.update", { id: 1 }))).code).toBe("SCOPE_MISSING");
  });

  it("maps 'Not found' to NOT_FOUND", async () => {
    sequence([[400, { error: "", error_description: "Not found" }]]);
    expect((await caught(bitrix("crm.contact.get", { id: 9 }))).code).toBe("NOT_FOUND");
  });

  it("does not retry a 5xx on a write and reports OUTCOME_UNKNOWN", async () => {
    const seen = sequence([[500, { error: "INTERNAL_SERVER_ERROR", error_description: "boom" }]]);
    expect((await caught(bitrix("crm.item.update", {}))).code).toBe("OUTCOME_UNKNOWN");
    expect(seen).toHaveLength(1);
  });

  it("retries a 5xx on a read, then reports PROVIDER_DOWN", async () => {
    const seen = sequence([[500, { error: "INTERNAL_SERVER_ERROR" }]]);
    expect((await caught(bitrix("crm.item.get", {}))).code).toBe("PROVIDER_DOWN");
    expect(seen).toHaveLength(4);
  });

  it("redacts the webhook from a provider error description", async () => {
    sequence([[400, { error: "ERROR_CORE", error_description: `bad call to ${WEBHOOK}/x` }]]);
    const err = await caught(bitrix("crm.contact.update", { id: 1 }));
    expect(err.code).toBe("PROVIDER_REFUSED");
    expect(err.message).not.toContain(SECRET);
  });

  it("redact() removes the URL and the bare code", () => {
    expect(redact(`${WEBHOOK}/profile and ${SECRET}`)).toBe("[redacted]/profile and [redacted]");
  });
});
