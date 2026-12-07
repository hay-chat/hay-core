import { describe, it, expect } from "vitest";
import { mcpEnv, readApiKey, readOriginCep } from "./connection";

const config = (values: Record<string, unknown>) => ({
  getOptional: <T = unknown>(key: string) => values[key] as T | undefined,
});

describe("readApiKey", () => {
  it("trims and strips a pasted header name", () => {
    expect(readApiKey(config({}))).toBe("");
    expect(readApiKey(config({ apiKey: "  abc-123 " }))).toBe("abc-123");
    expect(readApiKey(config({ apiKey: "api-key: abc-123" }))).toBe("abc-123");
  });
});

describe("readOriginCep", () => {
  it("returns 8 digits, empty when unset, null when not a CEP", () => {
    expect(readOriginCep(config({}))).toBe("");
    expect(readOriginCep(config({ originCep: "04.012-080" }))).toBe("04012080");
    expect(readOriginCep(config({ originCep: "4012080" }))).toBeNull();
    expect(readOriginCep(config({ originCep: "00000-000" }))).toBeNull();
  });
});

describe("mcpEnv", () => {
  it("passes the key, a valid origin CEP and the stale threshold", () => {
    expect(mcpEnv(config({ apiKey: "k", originCep: "80010-000", staleTrackingDays: 7 }))).toEqual({
      INTELIPOST_API_KEY: "k",
      INTELIPOST_ORIGIN_CEP: "80010000",
      STALE_TRACKING_DOMESTIC_DAYS: "7",
    });
    expect(mcpEnv(config({ apiKey: "k", originCep: "bad" }))).toEqual({ INTELIPOST_API_KEY: "k" });
  });
});
