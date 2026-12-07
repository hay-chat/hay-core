import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { encodeValue, columnLabels } = require("../lib/values");

const col = (type, settings = {}) => ({ id: "c", title: "Col", type, settings });
const codeOf = (fn) => {
  try {
    fn();
    return null;
  } catch (e) {
    return e.code;
  }
};

describe("encodeValue", () => {
  it("encodes each writable column type", () => {
    expect(encodeValue(col("text"), " hi ")).toBe("hi");
    expect(encodeValue(col("numbers"), "12,5")).toBe("12.5");
    expect(encodeValue(col("email"), "a@b.co")).toEqual({ email: "a@b.co", text: "a@b.co" });
    expect(encodeValue(col("link"), "https://x.io")).toEqual({ url: "https://x.io", text: "https://x.io" });
    expect(encodeValue(col("date"), "2026-12-10T14:30")).toEqual({ date: "2026-12-10", time: "14:30:00" });
    expect(encodeValue(col("checkbox"), "yes")).toEqual({ checked: "true" });
    expect(encodeValue(col("checkbox"), false)).toBeNull();
    expect(encodeValue(col("phone"), "+351 912 345 678")).toEqual({ phone: "+351912345678", countryShortName: "PT" });
    expect(encodeValue(col("phone"), "11 98765-4321 br")).toEqual({ phone: "11987654321", countryShortName: "BR" });
    expect(encodeValue(col("text"), null)).toBeNull();
  });

  it("refuses values of the wrong shape", () => {
    expect(codeOf(() => encodeValue(col("numbers"), "ten"))).toBe("BAD_INPUT");
    expect(codeOf(() => encodeValue(col("email"), "nope"))).toBe("BAD_INPUT");
    expect(codeOf(() => encodeValue(col("date"), "next tuesday"))).toBe("BAD_INPUT");
    expect(codeOf(() => encodeValue(col("link"), "x.io"))).toBe("BAD_INPUT");
    expect(codeOf(() => encodeValue(col("people"), "Ana"))).toBe("BAD_INPUT");
  });

  it("reads labels from the typed settings and the older map shape", () => {
    expect(columnLabels(col("status", { labels: [{ id: 1, label: "Done" }, { id: 2, label: "" }] }))).toEqual([{ id: 1, label: "Done" }]);
    expect(columnLabels(col("status", { labels: { 0: "Working", 1: "Done" } }))).toEqual([
      { id: 0, label: "Working" },
      { id: 1, label: "Done" },
    ]);
  });
});
