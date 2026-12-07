import { createRequire } from "node:module";
import { describe, it, expect } from "vitest";

const require = createRequire(import.meta.url);
const { normalizeCep, parseNumber, toIso, fold, formatBrl } = require("../lib/format");

function codeOf(fn) {
  try {
    fn();
  } catch (err) {
    return err.code;
  }
  return null;
}

describe("normalizeCep", () => {
  it("accepts the ways people write a CEP", () => {
    for (const input of ["01310-100", "01.310-100", " 01310100 ", "01310 100"]) {
      expect(normalizeCep(input)).toBe("01310100");
    }
  });

  it("refuses anything that is not 8 digits, naming the field", () => {
    for (const bad of [
      "",
      "1310100",
      "013101000",
      "0131O-100",
      "abcdefgh",
      "00000-000",
      null,
      undefined,
    ]) {
      expect(codeOf(() => normalizeCep(bad, "destination_cep"))).toBe("BAD_INPUT");
    }
    try {
      normalizeCep("123", "destination_cep");
    } catch (err) {
      expect(err.details.field).toBe("destination_cep");
      expect(err.message).toMatch(/8 digits/);
    }
  });
});

describe("parseNumber", () => {
  it("reads Brazilian and international spellings", () => {
    expect(parseNumber(12.5)).toBe(12.5);
    expect(parseNumber("23.45")).toBe(23.45);
    expect(parseNumber("23,45")).toBe(23.45);
    expect(parseNumber("R$ 1.299,90")).toBe(1299.9);
    expect(parseNumber("1,299.90")).toBe(1299.9);
    expect(parseNumber("0,5 kg")).toBe(0.5);
    expect(parseNumber("1.299.000")).toBe(1299000);
  });

  it("returns null when there is no number", () => {
    expect(parseNumber("")).toBeNull();
    expect(parseNumber("abc")).toBeNull();
    expect(parseNumber(null)).toBeNull();
    expect(parseNumber(Number.NaN)).toBeNull();
  });
});

describe("toIso", () => {
  it("reads ISO and Brazilian dates, as Brasília time when no offset is given", () => {
    expect(toIso("2026-12-01T10:00:00")).toBe("2026-12-01T10:00:00-03:00");
    expect(toIso("2026-12-01 10:00:00")).toBe("2026-12-01T10:00:00-03:00");
    expect(toIso("2026-12-01T10:00:00Z")).toBe("2026-12-01T10:00:00Z");
    expect(toIso("01/12/2026 10:05")).toBe("2026-12-01T10:05:00-03:00");
    expect(toIso("01/12/2026")).toBe("2026-12-01T00:00:00-03:00");
  });

  it("returns null for anything else", () => {
    expect(toIso("")).toBeNull();
    expect(toIso("ontem")).toBeNull();
    expect(toIso(undefined)).toBeNull();
    expect(toIso("32/13/2026")).toBeNull();
  });
});

describe("helpers", () => {
  it("folds accents and case, formats BRL", () => {
    expect(fold("  São  Paulo ")).toBe("sao paulo");
    expect(formatBrl(23.4)).toBe("R$ 23,40");
  });
});
