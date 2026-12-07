import { describe, it, expect } from "vitest";
import { mcpEnv, readOriginCep, readToken } from "./connection";

const config = (values: Record<string, unknown>) => ({
  getOptional: <T = unknown>(key: string) => values[key] as T | undefined,
});

describe("readToken", () => {
  it("trims and strips a pasted prefix", () => {
    expect(readToken(config({}))).toBe("");
    expect(readToken(config({ token: "  abc-123 " }))).toBe("abc-123");
    expect(readToken(config({ token: "token: abc-123" }))).toBe("abc-123");
    expect(readToken(config({ token: "Bearer abc-123" }))).toBe("abc-123");
  });
});

describe("readOriginCep", () => {
  it("returns 8 digits, empty when unset, null when not a CEP", () => {
    expect(readOriginCep(config({}))).toBe("");
    expect(readOriginCep(config({ originCep: "01.310-100" }))).toBe("01310100");
    expect(readOriginCep(config({ originCep: "1310100" }))).toBeNull();
    expect(readOriginCep(config({ originCep: "00000-000" }))).toBeNull();
  });
});

describe("mcpEnv", () => {
  it("passes the token, a valid origin CEP and the stale threshold", () => {
    expect(
      mcpEnv(config({ token: "t", originCep: "80010-000", staleTrackingDomesticDays: 7 })),
    ).toEqual({
      FRENET_TOKEN: "t",
      FRENET_ORIGIN_CEP: "80010000",
      STALE_TRACKING_DOMESTIC_DAYS: "7",
    });
    expect(mcpEnv(config({ token: "t", originCep: "bad" }))).toEqual({ FRENET_TOKEN: "t" });
  });
});
