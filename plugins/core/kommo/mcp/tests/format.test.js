import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { parseDeadline, parseDate, parseTime, matchByName } = require("../lib/format");

const NOW = new Date("2026-12-07T12:00:00Z");
const unix = (iso) => Date.parse(iso) / 1000;

describe("parseDeadline", () => {
  it("reads a date and time in the given zone and returns Unix seconds", () => {
    expect(
      parseDeadline({ date: "24/12/2026", time: "3pm", timeZone: "America/Sao_Paulo" }, NOW),
    ).toEqual({
      completeTill: unix("2026-12-24T18:00:00Z"),
      readAs: "2026-12-24 15:00 America/Sao_Paulo",
    });
  });

  it("defaults to tomorrow at end of day, and takes ISO with an offset as is", () => {
    expect(parseDeadline({}, NOW).completeTill).toBe(unix("2026-12-08T23:59:00Z"));
    expect(parseDeadline({ date: "amanhã", timeZone: "Europe/Lisbon" }, NOW).readAs).toMatch(
      /^2026-12-08 23:59 Europe\/Lisbon/,
    );
    expect(parseDeadline({ date: "2026-12-10T09:00:00-03:00" }, NOW).completeTill).toBe(
      unix("2026-12-10T12:00:00Z"),
    );
  });

  it("refuses unreadable input, unknown zones and past deadlines", () => {
    expect(() => parseDeadline({ date: "someday" }, NOW)).toThrow(/Could not read/);
    expect(() => parseDeadline({ time: "25:00" }, NOW)).toThrow(/as a time/);
    expect(() => parseDeadline({ timeZone: "Mars/Base" }, NOW)).toThrow(/not a time zone/);
    expect(() => parseDeadline({ date: "today", time: "09:00" }, NOW)).toThrow(/in the past/);
  });
});

describe("parsers", () => {
  it("reads relative dates and loose times", () => {
    expect(parseDate("em 3 dias", "2026-12-07")).toBe("2026-12-10");
    expect(parseDate("31/02/2026", "2026-12-07")).toBeNull();
    expect(parseTime("15h30")).toBe("15:30");
    expect(parseTime("12am")).toBe("00:00");
  });

  it("matches names leniently and returns candidates when ambiguous", () => {
    const items = [
      { id: 1, name: "Proposta enviada" },
      { id: 2, name: "Proposta aceita" },
    ];
    expect(matchByName(items, "proposta ENVIADA", (i) => i.name).match.id).toBe(1);
    expect(matchByName(items, "proposta", (i) => i.name).candidates).toHaveLength(2);
  });
});
