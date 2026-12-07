import { createRequire } from "node:module";
import { describe, it, expect } from "vitest";

const require = createRequire(import.meta.url);
const { parseWorkingHours, describeWorkingHours } = require("../lib/hours");

const H = (h, m = 0) => h * 60 + m;

describe("parseWorkingHours", () => {
  it("reads a weekday range", () => {
    const week = parseWorkingHours("Mon-Fri 09:00-17:00");
    for (const d of [1, 2, 3, 4, 5]) expect(week[d]).toEqual([[H(9), H(17)]]);
    expect(week[0]).toEqual([]);
    expect(week[6]).toEqual([]);
  });

  it("reads several entries, split days and lunch breaks", () => {
    const week = parseWorkingHours("Mon-Fri 9:00-12:00, 13:00-18:00; Sat 9-13");
    expect(week[3]).toEqual([
      [H(9), H(12)],
      [H(13), H(18)],
    ]);
    expect(week[6]).toEqual([[H(9), H(13)]]);
  });

  it("reads Portuguese and Spanish day names and 'h' times", () => {
    const pt = parseWorkingHours("seg a sex 08h-18h\nsábado 08h às 12h".replace("às", "a"));
    expect(pt[1]).toEqual([[H(8), H(18)]]);
    expect(pt[6]).toEqual([[H(8), H(12)]]);
    const ptFull = parseWorkingHours("Segunda-feira, Quarta-feira: 10:00-16:00");
    expect(ptFull[1]).toEqual([[H(10), H(16)]]);
    expect(ptFull[3]).toEqual([[H(10), H(16)]]);
    expect(ptFull[2]).toEqual([]);
    const es = parseWorkingHours("lun-vie 9am-5pm");
    expect(es[5]).toEqual([[H(9), H(17)]]);
  });

  it("reads lists, wrapping ranges and 'daily'", () => {
    expect(parseWorkingHours("mon, wed, fri 10-12")[3]).toEqual([[H(10), H(12)]]);
    const wrap = parseWorkingHours("fri-mon 10:00-14:00");
    expect([5, 6, 0, 1].every((d) => wrap[d].length === 1)).toBe(true);
    expect(wrap[3]).toEqual([]);
    const daily = parseWorkingHours("daily 10:00-22:00");
    expect(Object.values(daily).every((r) => r.length === 1)).toBe(true);
  });

  it("merges overlapping ranges for the same day", () => {
    expect(parseWorkingHours("mon 9-12; mon 11-14")[1]).toEqual([[H(9), H(14)]]);
  });

  it.each([
    ["", /empty/],
    ["09:00-17:00", /needs days and times/],
    ["Funday 09:00-17:00", /not a day of the week/],
    ["Mon-Fri 17:00-09:00", /ends before it starts/],
    ["Mon nine to five", /needs days and times|not a day/],
    ["Mon 9:00", /not a time range/],
  ])("refuses %j with a fixable message", (spec, message) => {
    expect(() => parseWorkingHours(spec)).toThrow(message);
  });
});

describe("describeWorkingHours", () => {
  it("lists open days from Monday", () => {
    expect(describeWorkingHours(parseWorkingHours("Sat 9-13; Mon 9-12, 13-17"))).toBe(
      "Mon 09:00-12:00, 13:00-17:00; Sat 09:00-13:00",
    );
  });
});
