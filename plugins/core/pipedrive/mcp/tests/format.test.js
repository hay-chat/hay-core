import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const {
  parseDue,
  parseTime,
  parseDate,
  excerpt,
  toNoteHtml,
  matchByName,
} = require("../lib/format");

const NOW = new Date("2026-12-07T23:30:00Z");

describe("parseDue", () => {
  it("reads relative dates in the given time zone", () => {
    // 23:30 UTC on the 7th is still the 7th in Lisbon (UTC+0 in December)...
    expect(parseDue({ date: "today", timeZone: "Europe/Lisbon" }, NOW).dueDate).toBe("2026-12-07");
    // ...but already the 8th in Tokyo.
    expect(parseDue({ date: "today", timeZone: "Asia/Tokyo" }, NOW).dueDate).toBe("2026-12-08");
    expect(parseDue({ date: "in 3 days" }, NOW).dueDate).toBe("2026-12-10");
    expect(parseDue({ date: "em 2 semanas" }, NOW).dueDate).toBe("2026-12-21");
    expect(parseDue({}, NOW)).toEqual({ dueDate: "2026-12-08", readAs: "2026-12-08, no set time" });
  });

  it("converts a local time to UTC, across a date line", () => {
    expect(
      parseDue({ date: "2026-12-24", time: "22:00", timeZone: "America/Sao_Paulo" }, NOW),
    ).toEqual({
      dueDate: "2026-12-25",
      dueTime: "01:00",
      readAs: "2026-12-24 22:00 America/Sao_Paulo",
    });
  });

  it("takes an ISO date-time with an offset as is", () => {
    expect(parseDue({ date: "2026-12-24T10:00:00+01:00" }, NOW)).toMatchObject({
      dueDate: "2026-12-24",
      dueTime: "09:00",
    });
  });

  it("refuses an unknown time zone or time", () => {
    expect(() => parseDue({ timeZone: "Mars/Olympus" }, NOW)).toThrow(/IANA/);
    expect(() => parseDue({ date: "today", time: "25:00" }, NOW)).toThrow(/as a time/);
  });
});

describe("parsers", () => {
  it("reads times and dates people type", () => {
    expect(parseTime("3pm")).toBe("15:00");
    expect(parseTime("12am")).toBe("00:00");
    expect(parseTime("15h30")).toBe("15:30");
    expect(parseTime("9:05")).toBe("09:05");
    expect(parseTime("noonish")).toBeNull();
    expect(parseDate("24/12/2026", "2026-12-07")).toBe("2026-12-24");
    expect(parseDate("2026-02-30", "2026-12-07")).toBeNull();
  });

  it("matches names leniently but never guesses between two", () => {
    const stages = [
      { id: 1, name: "Proposal made" },
      { id: 2, name: "Negotiations started" },
      { id: 3, name: "Proposal accepted" },
    ];
    expect(matchByName(stages, "negociations", (s) => s.name).match).toBeNull();
    expect(matchByName(stages, "negotiations", (s) => s.name).match.id).toBe(2);
    expect(matchByName(stages, "proposal", (s) => s.name).candidates).toHaveLength(2);
    expect(matchByName(stages, "PROPOSAL MADE", (s) => s.name).match.id).toBe(1);
  });

  it("turns note HTML into plain text and back", () => {
    expect(excerpt("<p>A &amp; B</p><p>C<br>D</p>")).toBe("A & B C D");
    expect(excerpt("x".repeat(400)).length).toBe(280);
    expect(toNoteHtml("a\nb\n\nc")).toBe("<p>a<br>b</p><p>c</p>");
  });
});
