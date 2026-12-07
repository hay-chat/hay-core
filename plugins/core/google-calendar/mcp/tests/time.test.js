import { createRequire } from "node:module";
import { describe, it, expect } from "vitest";

const require = createRequire(import.meta.url);
const t = require("../lib/time");

const iso = (d) => d.toISOString();

describe("zonedToUtc", () => {
  it("converts a wall time in winter and summer (Lisbon)", () => {
    expect(iso(t.zonedToUtc({ year: 2026, month: 12, day: 10 }, 9 * 60, "Europe/Lisbon"))).toBe(
      "2026-12-10T09:00:00.000Z",
    );
    expect(iso(t.zonedToUtc({ year: 2026, month: 7, day: 10 }, 9 * 60, "Europe/Lisbon"))).toBe(
      "2026-07-10T08:00:00.000Z",
    );
  });

  it("handles zones behind UTC and without DST", () => {
    expect(
      iso(t.zonedToUtc({ year: 2026, month: 12, day: 10 }, 14 * 60, "America/Sao_Paulo")),
    ).toBe("2026-12-10T17:00:00.000Z");
  });

  it("returns null for a wall time skipped by spring-forward", () => {
    // New York jumps 02:00 → 03:00 on 8 Mar 2026.
    expect(
      t.zonedToUtc({ year: 2026, month: 3, day: 8 }, 2 * 60 + 30, "America/New_York"),
    ).toBeNull();
    expect(iso(t.zonedToUtc({ year: 2026, month: 3, day: 8 }, 3 * 60, "America/New_York"))).toBe(
      "2026-03-08T07:00:00.000Z",
    );
  });

  it("gives one instant for a repeated wall time on fall-back day", () => {
    const at = t.zonedToUtc({ year: 2026, month: 11, day: 1 }, 60 + 30, "America/New_York");
    expect(["2026-11-01T05:30:00.000Z", "2026-11-01T06:30:00.000Z"]).toContain(iso(at));
  });
});

describe("parseDay", () => {
  const now = new Date("2026-12-07T23:30:00Z"); // already the 8th in Tokyo

  it("reads ISO dates, day-first dates and relative words in pt/en/es", () => {
    expect(t.parseDay("2026-12-10", "UTC", now)).toEqual({ year: 2026, month: 12, day: 10 });
    expect(t.parseDay("10/12/2026", "UTC", now)).toEqual({ year: 2026, month: 12, day: 10 });
    expect(t.parseDay("tomorrow", "UTC", now)).toEqual({ year: 2026, month: 12, day: 8 });
    expect(t.parseDay("Amanhã", "UTC", now)).toEqual({ year: 2026, month: 12, day: 8 });
    expect(t.parseDay("hoy", "Asia/Tokyo", now)).toEqual({ year: 2026, month: 12, day: 8 });
  });

  it("refuses dates that do not exist or cannot be read", () => {
    expect(() => t.parseDay("2026-02-30", "UTC", now)).toThrow(/not a valid date/);
    expect(() => t.parseDay("next week-ish", "UTC", now)).toThrow(/Could not read the date/);
  });
});

describe("parseClock", () => {
  it.each([
    ["14:00", 840],
    ["9", 540],
    ["2pm", 840],
    ["2:30 PM", 870],
    ["12am", 0],
    ["14h", 840],
    ["14h30", 870],
    ["24:00", 1440],
  ])("%s → %i", (input, minutes) => {
    expect(t.parseClock(input)).toBe(minutes);
  });

  it.each(["25:00", "13pm", "noonish", "9:75"])("rejects %s", (input) => {
    expect(t.parseClock(input)).toBeNull();
  });
});

describe("parseInstant", () => {
  it("keeps an instant with an offset or Z", () => {
    expect(iso(t.parseInstant("2026-12-10T17:00:00Z", "Europe/Lisbon"))).toBe(
      "2026-12-10T17:00:00.000Z",
    );
    expect(iso(t.parseInstant("2026-12-10T14:00:00-03:00", "Europe/Lisbon"))).toBe(
      "2026-12-10T17:00:00.000Z",
    );
  });

  it("reads a local time without offset in the business's zone", () => {
    expect(iso(t.parseInstant("2026-12-10 14:00", "America/Sao_Paulo"))).toBe(
      "2026-12-10T17:00:00.000Z",
    );
    expect(iso(t.parseInstant("2026-07-10T09:00:00", "Europe/Lisbon"))).toBe(
      "2026-07-10T08:00:00.000Z",
    );
    expect(iso(t.parseInstant("2026-12-10 2pm", "UTC"))).toBe("2026-12-10T14:00:00.000Z");
  });

  it("refuses unreadable and non-existent times", () => {
    expect(() => t.parseInstant("next tuesday", "UTC")).toThrow(/Could not read the time/);
    expect(() => t.parseInstant("2026-03-08 02:30", "America/New_York")).toThrow(/does not exist/);
  });
});

describe("formatting", () => {
  it("labels times in the given zone", () => {
    const start = new Date("2026-12-10T17:00:00Z");
    const end = new Date("2026-12-10T17:30:00Z");
    expect(t.formatRange(start, end, "America/Sao_Paulo")).toBe(
      "Thu, 10 Dec 2026, 14:00–14:30 (America/Sao_Paulo)",
    );
    expect(t.formatDay({ year: 2026, month: 12, day: 10 })).toBe("Thu, 10 Dec 2026");
  });
});
