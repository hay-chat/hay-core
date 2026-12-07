/**
 * The shared helpers: input normalising and the HTTP client's error mapping.
 */
import { describe, it, expect, afterEach, vi } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { normalizePhone, normalizeEmail, contactKeys, parseTags, parseDueDate, parseTime } = require("../lib/input");
const { send, parseErrorBody } = require("../lib/http");

describe("input", () => {
  it("puts Brazilian phone numbers in international form", () => {
    expect(normalizePhone("(11) 98765-4321")).toBe("+5511987654321");
    expect(normalizePhone("011 98765-4321")).toBe("+5511987654321");
    expect(normalizePhone("1133334444")).toBe("+551133334444");
    expect(normalizePhone("+1 415 555 0100")).toBe("+14155550100");
    expect(normalizePhone("0055 11 98765-4321")).toBe("+5511987654321");
    expect(normalizePhone("98765-4321")).toBeNull();
  });

  it("validates emails and asks for an identifier", () => {
    expect(normalizeEmail(" Ana@Example.COM ")).toBe("ana@example.com");
    expect(normalizeEmail("ana@")).toBeNull();
    expect(() => contactKeys({ email: "ana@" })).toThrow(/not a valid email/);
    expect(() => contactKeys({})).toThrow(/email or phone/);
    expect(contactKeys({ email: "a@b.co", phone: "" })).toEqual({ email: "a@b.co", phone: null });
  });

  it("deduplicates tags case- and accent-insensitively", () => {
    expect(parseTags("cliente, Cliente , ,promoção,promocao")).toEqual(["cliente", "promoção"]);
    expect(parseTags(["a", "A", "b"])).toEqual(["a", "b"]);
  });

  it("reads due dates and times, refusing impossible ones", () => {
    const now = new Date("2026-12-07T15:00:00Z");
    expect(parseDueDate(undefined, now)).toBe("2026-12-08");
    expect(parseDueDate("hoje", now)).toBe("2026-12-07");
    expect(parseDueDate("Amanhã", now)).toBe("2026-12-08");
    expect(parseDueDate("5/1/2027", now)).toBe("2027-01-05");
    expect(parseDueDate("2027-01-05T10:00:00Z", now)).toBe("2027-01-05");
    expect(() => parseDueDate("31/02/2027", now)).toThrow(/not a date/);
    expect(() => parseDueDate("2027-13-01", now)).toThrow(/not a date/);
    expect(parseTime("9")).toBe("09:00");
    expect(parseTime("14h30")).toBe("14:30");
    expect(parseTime("14H")).toBe("14:00");
    expect(() => parseTime("25:00")).toThrow(/not a time/);
  });
});

describe("parseErrorBody", () => {
  it("reads every RD Station error shape", () => {
    expect(parseErrorBody('{"errors":{"error_type":"UNAUTHORIZED","error_message":"Invalid token"}}')).toEqual({
      messages: ["Invalid token"],
      types: ["UNAUTHORIZED"],
    });
    expect(
      parseErrorBody(
        '{"errors":[{"error_type":"INVALID_FIELDS","error_message":"must be a valid email","path":"$.payload.email"}]}',
      ),
    ).toEqual({ messages: ["payload.email: must be a valid email"], types: ["INVALID_FIELDS"] });
    expect(
      parseErrorBody('{"errors":{"cf_plano":[{"error_type":"INVALID_OPTION","error_message":"invalid option"}]}}').messages,
    ).toEqual(["cf_plano: invalid option"]);
    expect(parseErrorBody('{"errors":{"name":["não pode ficar em branco"]}}').messages).toEqual([
      "name: não pode ficar em branco",
    ]);
    expect(parseErrorBody('{"error":"Unauthorized"}').messages).toEqual(["Unauthorized"]);
    expect(parseErrorBody("<html>oops</html>")).toEqual({ messages: [], types: [] });
  });
});

describe("send", () => {
  afterEach(() => vi.unstubAllGlobals());
  const base = {
    product: "RD Station CRM",
    url: new URL("https://crm.rdstation.com/api/v1/deals?token=secret"),
    path: "/deals",
    headers: {},
    describe: () => null,
  };
  const reply = (status, text) => ({ ok: status < 400, status, text: async () => text, headers: { get: () => null } });

  it("retries a failed read and returns the answer", async () => {
    const fetch = vi.fn().mockResolvedValueOnce(reply(502, "")).mockResolvedValueOnce(reply(200, '{"ok":1}'));
    vi.stubGlobal("fetch", fetch);
    await expect(send({ ...base, method: "GET" })).resolves.toEqual({ ok: 1 });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("never retries a write that may have landed, and keeps the token out of the error", async () => {
    const fetch = vi.fn().mockRejectedValue(new Error("socket hang up"));
    vi.stubGlobal("fetch", fetch);
    const err = await send({ ...base, method: "POST", body: {} }).catch((e) => e);
    expect(err.code).toBe("OUTCOME_UNKNOWN");
    expect(JSON.stringify({ message: err.message, details: err.details })).not.toMatch(/secret/);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("treats a non-JSON success as a provider failure", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(reply(200, "<html>")));
    await expect(send({ ...base, method: "GET" })).rejects.toMatchObject({ code: "PROVIDER_DOWN" });
  });

  it("maps 403 to SCOPE_MISSING and 404 to NOT_FOUND", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(reply(403, "")).mockResolvedValueOnce(reply(404, "")));
    await expect(send({ ...base, method: "GET" })).rejects.toMatchObject({ code: "SCOPE_MISSING" });
    await expect(send({ ...base, method: "GET" })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});
