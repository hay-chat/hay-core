/**
 * The slot rules every booking depends on: working hours minus busy time, in
 * the business's zone, across DST changes, with buffer, notice and horizon.
 */
import { createRequire } from "node:module";
import { describe, it, expect } from "vitest";

const require = createRequire(import.meta.url);
const { computeSlots } = require("../lib/slots");
const { parseWorkingHours } = require("../lib/hours");

const day = (s) => {
  const [year, month, d] = s.split("-").map(Number);
  return { year, month, day: d };
};
const busy = (start, end) => ({ start: new Date(start), end: new Date(end) });
const starts = (slots) => slots.map((s) => s.start.toISOString());

const base = {
  tz: "Europe/Lisbon",
  week: parseWorkingHours("Mon-Fri 09:00-12:00"),
  slotMinutes: 60,
  now: new Date("2026-12-01T00:00:00Z"),
};

describe("computeSlots", () => {
  it("fills working hours on the slot grid and skips closed days", () => {
    // Fri 11 Dec → Mon 14 Dec: the weekend has no hours.
    const slots = computeSlots({ ...base, from: day("2026-12-11"), to: day("2026-12-14") });
    expect(starts(slots)).toEqual([
      "2026-12-11T09:00:00.000Z",
      "2026-12-11T10:00:00.000Z",
      "2026-12-11T11:00:00.000Z",
      "2026-12-14T09:00:00.000Z",
      "2026-12-14T10:00:00.000Z",
      "2026-12-14T11:00:00.000Z",
    ]);
    expect(slots[0].end.toISOString()).toBe("2026-12-11T10:00:00.000Z");
  });

  it("never lets a slot run past closing time", () => {
    const slots = computeSlots({
      ...base,
      week: parseWorkingHours("Mon-Fri 09:00-10:45"),
      slotMinutes: 30,
      from: day("2026-12-10"),
      to: day("2026-12-10"),
    });
    expect(starts(slots)).toEqual([
      "2026-12-10T09:00:00.000Z",
      "2026-12-10T09:30:00.000Z",
      "2026-12-10T10:00:00.000Z",
    ]);
  });

  it("respects split hours (lunch break)", () => {
    const slots = computeSlots({
      ...base,
      week: parseWorkingHours("Thu 09:00-10:00, 14:00-15:00"),
      from: day("2026-12-10"),
      to: day("2026-12-10"),
    });
    expect(starts(slots)).toEqual(["2026-12-10T09:00:00.000Z", "2026-12-10T14:00:00.000Z"]);
  });

  it("removes slots that overlap busy time, including partial overlaps", () => {
    const slots = computeSlots({
      ...base,
      from: day("2026-12-10"),
      to: day("2026-12-10"),
      busy: [busy("2026-12-10T09:30:00Z", "2026-12-10T09:45:00Z")],
    });
    expect(starts(slots)).toEqual(["2026-12-10T10:00:00.000Z", "2026-12-10T11:00:00.000Z"]);
  });

  it("treats busy end as exclusive: a slot may start when an event ends", () => {
    const slots = computeSlots({
      ...base,
      from: day("2026-12-10"),
      to: day("2026-12-10"),
      busy: [busy("2026-12-10T09:00:00Z", "2026-12-10T10:00:00Z")],
    });
    expect(starts(slots)[0]).toBe("2026-12-10T10:00:00.000Z");
  });

  it("keeps the buffer on both sides of busy time", () => {
    const slots = computeSlots({
      ...base,
      bufferMinutes: 15,
      from: day("2026-12-10"),
      to: day("2026-12-10"),
      busy: [busy("2026-12-10T10:00:00Z", "2026-12-10T10:30:00Z")],
    });
    // 09:00-10:00 ends inside the 09:45 buffer edge; 11:00 starts after 10:45.
    expect(starts(slots)).toEqual(["2026-12-10T11:00:00.000Z"]);
  });

  it("blocks every day a multi-day busy event covers", () => {
    const slots = computeSlots({
      ...base,
      from: day("2026-12-09"),
      to: day("2026-12-11"),
      busy: [busy("2026-12-09T00:00:00Z", "2026-12-11T00:00:00Z")],
    });
    expect(starts(slots).every((s) => s.startsWith("2026-12-11"))).toBe(true);
    expect(slots).toHaveLength(3);
  });

  it("applies minimum notice from now", () => {
    const slots = computeSlots({
      ...base,
      minNoticeMinutes: 120,
      now: new Date("2026-12-10T08:30:00Z"),
      from: day("2026-12-10"),
      to: day("2026-12-10"),
    });
    expect(starts(slots)).toEqual(["2026-12-10T11:00:00.000Z"]);
  });

  it("stops at the booking horizon", () => {
    const slots = computeSlots({
      ...base,
      maxDaysAhead: 3,
      now: new Date("2026-12-07T10:00:00Z"),
      from: day("2026-12-07"),
      to: day("2026-12-14"),
    });
    const last = slots[slots.length - 1].start.toISOString();
    expect(last).toBe("2026-12-10T10:00:00.000Z"); // exactly 3 days after Mon 10:00 (inclusive)
    expect(starts(slots)[0]).toBe("2026-12-07T10:00:00.000Z"); // no notice set: now is bookable
  });

  it("returns nothing on a day without hours", () => {
    expect(computeSlots({ ...base, from: day("2026-12-12"), to: day("2026-12-13") })).toEqual([]);
  });

  describe("DST", () => {
    it("keeps local opening times across spring-forward (Lisbon, 29 Mar 2026)", () => {
      const slots = computeSlots({
        ...base,
        week: parseWorkingHours("daily 09:00-10:00"),
        now: new Date("2026-03-01T00:00:00Z"),
        from: day("2026-03-28"),
        to: day("2026-03-30"),
      });
      // 09:00 WET = 09:00Z before the change, 09:00 WEST = 08:00Z after.
      expect(starts(slots)).toEqual([
        "2026-03-28T09:00:00.000Z",
        "2026-03-29T08:00:00.000Z",
        "2026-03-30T08:00:00.000Z",
      ]);
    });

    it("keeps local opening times across fall-back (New York, 1 Nov 2026)", () => {
      const slots = computeSlots({
        ...base,
        tz: "America/New_York",
        week: parseWorkingHours("daily 09:00-10:00"),
        now: new Date("2026-10-01T00:00:00Z"),
        from: day("2026-10-31"),
        to: day("2026-11-02"),
      });
      expect(starts(slots)).toEqual([
        "2026-10-31T13:00:00.000Z",
        "2026-11-01T14:00:00.000Z",
        "2026-11-02T14:00:00.000Z",
      ]);
    });

    it("skips wall times that do not exist on spring-forward night", () => {
      const slots = computeSlots({
        ...base,
        tz: "America/New_York",
        week: parseWorkingHours("daily 01:00-04:00"),
        now: new Date("2026-03-01T00:00:00Z"),
        from: day("2026-03-08"),
        to: day("2026-03-08"),
      });
      // 01:00 EST (06:00Z) exists; 02:00 does not; 03:00 EDT = 07:00Z.
      expect(starts(slots)).toEqual(["2026-03-08T06:00:00.000Z", "2026-03-08T07:00:00.000Z"]);
      // Every slot is one real hour long.
      for (const s of slots) expect(s.end - s.start).toBe(3_600_000);
    });

    it("compares busy time as instants across the change", () => {
      // A busy event at 09:00 local on the day after the change (08:00Z).
      const slots = computeSlots({
        ...base,
        week: parseWorkingHours("daily 09:00-11:00"),
        now: new Date("2026-03-01T00:00:00Z"),
        from: day("2026-03-30"),
        to: day("2026-03-30"),
        busy: [busy("2026-03-30T08:00:00Z", "2026-03-30T09:00:00Z")],
      });
      expect(starts(slots)).toEqual(["2026-03-30T09:00:00.000Z"]);
    });
  });

  it("works in a zone behind UTC across midnight UTC", () => {
    const slots = computeSlots({
      ...base,
      tz: "America/Sao_Paulo",
      week: parseWorkingHours("Thu 20:00-22:00"),
      from: day("2026-12-10"),
      to: day("2026-12-10"),
    });
    expect(starts(slots)).toEqual(["2026-12-10T23:00:00.000Z", "2026-12-11T00:00:00.000Z"]);
  });
});
