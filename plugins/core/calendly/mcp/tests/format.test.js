import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const {
  parseMoment,
  resolveTimeZone,
  matchItem,
  cleanEmail,
  toUtcIso,
  formatRange,
} = require("../lib/format");

const NOW = new Date("2030-06-16T10:00:00Z");

describe("parseMoment", () => {
  it("keeps an instant with Z or an offset", () => {
    expect(parseMoment("2030-06-17T13:00:00Z", "Europe/Lisbon", "start").date.toISOString()).toBe(
      "2030-06-17T13:00:00.000Z",
    );
    expect(parseMoment("2030-06-17T10:00:00-03:00", "UTC", "start").date.toISOString()).toBe(
      "2030-06-17T13:00:00.000Z",
    );
  });

  it("reads a wall-clock time in the given zone, across DST", () => {
    expect(parseMoment("2030-06-17 14:00", "Europe/Lisbon", "start").date.toISOString()).toBe(
      "2030-06-17T13:00:00.000Z",
    );
    expect(parseMoment("2030-01-17T14:00", "Europe/Lisbon", "start").date.toISOString()).toBe(
      "2030-01-17T14:00:00.000Z",
    );
  });

  it("reads a day, today and tomorrow (also in Portuguese) as local midnight", () => {
    const day = parseMoment("2030-06-17", "America/Sao_Paulo", "start");
    expect(day.dayOnly).toBe(true);
    expect(day.date.toISOString()).toBe("2030-06-17T03:00:00.000Z");
    expect(parseMoment("amanhã", "Europe/Lisbon", "start", NOW).day).toEqual({
      year: 2030,
      month: 6,
      day: 17,
    });
    expect(parseMoment("today", "Europe/Lisbon", "start", NOW).day).toEqual({
      year: 2030,
      month: 6,
      day: 16,
    });
  });

  it("refuses what it cannot read, naming the field", () => {
    expect(() => parseMoment("next week sometime", "UTC", "start")).toThrow(/Could not read/);
  });
});

describe("helpers", () => {
  it("validates time zones with a fallback", () => {
    expect(resolveTimeZone(undefined, "Europe/Lisbon")).toBe("Europe/Lisbon");
    expect(resolveTimeZone(" America/New_York ", "UTC")).toBe("America/New_York");
    expect(resolveTimeZone(undefined, "Not/AZone")).toBe("UTC");
    expect(() => resolveTimeZone("Mars/Base", "UTC")).toThrow(/not a time zone/);
  });

  it("matches leniently and returns candidates when ambiguous", () => {
    const items = [
      { id: "1", name: "Intro Call" },
      { id: "2", name: "Intro Workshop" },
      { id: "3", name: "Démo" },
    ];
    const keys = (it) => [it.id];
    const names = (it) => [it.name];
    expect(matchItem(items, "demo", keys, names).match.id).toBe("3");
    expect(matchItem(items, "2", keys, names).match.id).toBe("2");
    expect(matchItem(items, "intro", keys, names).candidates).toHaveLength(2);
    expect(matchItem(items, "", keys, names).match).toBeNull();
  });

  it("cleans emails and formats times", () => {
    expect(cleanEmail("  Ana@Example.COM ")).toBe("ana@example.com");
    expect(() => cleanEmail("ana at example")).toThrow(/not an email/);
    expect(toUtcIso(new Date("2030-06-17T13:00:00.000Z"))).toBe("2030-06-17T13:00:00Z");
    expect(formatRange("2030-06-17T13:00:00Z", "2030-06-17T13:30:00Z", "Europe/Lisbon")).toBe(
      "Mon, 17 Jun 2030, 14:00–14:30",
    );
  });
});
