import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { safeCell, columnLetter, quoteTab, rowOfRange } = require("../lib/format");
const { parseWritableColumns } = require("../lib/settings");

describe("safeCell", () => {
  it("writes anything Sheets could read as a formula as text", () => {
    for (const v of ["=1+1", "+44 20", "-5", "@x", " =A1", "\t=x", "'quoted"]) {
      expect(safeCell("c", v)).toBe(`'${v}`);
    }
  });
  it("keeps plain text, numbers and booleans, and clears on null", () => {
    expect(safeCell("c", "Ana Silva")).toBe("Ana Silva");
    expect(safeCell("c", "ana@example.com")).toBe("ana@example.com");
    expect(safeCell("c", -5)).toBe(-5);
    expect(safeCell("c", true)).toBe(true);
    expect(safeCell("c", null)).toBe("");
  });
  it("refuses overlong text", () => {
    expect(() => safeCell("c", "x".repeat(5001))).toThrow(/too long/);
  });
});

describe("A1 helpers", () => {
  it("names columns and quotes tabs", () => {
    expect([0, 25, 26, 701, 702].map(columnLetter)).toEqual(["A", "Z", "AA", "ZZ", "AAA"]);
    expect(quoteTab("Bob's orders")).toBe("'Bob''s orders'");
    expect(rowOfRange("'Requests'!A7:F7")).toBe(7);
    expect(rowOfRange(undefined)).toBe(null);
  });
});

describe("parseWritableColumns", () => {
  it("reads Tab: Column lines", () => {
    const map = parseWritableColumns("Bookings: Phone, Notes\nbookings: Date\nno colon\nEmpty:");
    expect([...map.keys()]).toEqual(["bookings"]);
    expect([...map.get("bookings").columns]).toEqual(["phone", "notes", "date"]);
  });
});
