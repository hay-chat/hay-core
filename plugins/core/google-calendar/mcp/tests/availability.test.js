/**
 * list_event_types and get_available_slots: what the agent can offer.
 * "Now" is Mon 7 Dec 2026 09:00 UTC; the fixture business is in Lisbon (UTC+0
 * in December) and open Mon-Fri 09:00-12:00 with 30-minute slots.
 */
import { createRequire } from "node:module";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch, googleError } = require("./harness");
const { CAL, BASE, calendarEntry, freeBusyReply, setSettings } = require("./fixtures");
const { registerAvailabilityTools } = require("../tools/availability");
const { timing } = require("../lib/client");

let server;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-07T09:00:00Z"));
  timing.baseMs = 0;
  setSettings();
  server = createFakeServer();
  registerAvailabilityTools(server);
});
afterEach(() => vi.useRealTimers());

const calendarRoute = (overrides) => ({
  path: `${BASE}/users/me/calendarList/${CAL}`,
  reply: () => calendarEntry(overrides),
});

describe("list_event_types", () => {
  it("describes the bookable calendar and the rules", async () => {
    setSettings({ GOOGLE_CALENDAR_EVENT_TITLE: "Consultation", GOOGLE_CALENDAR_ADD_MEET: "true" });
    mockFetch([calendarRoute()]);
    const { isError, data } = await server.call("list_event_types");
    expect(isError).toBe(false);
    expect(data.eventTypes).toEqual([
      {
        calendar: "Studio",
        calendarId: "studio@example.com",
        title: "Consultation",
        lengthInMinutes: 30,
        timeZone: "Europe/Lisbon",
        workingHours:
          "Mon 09:00-12:00; Tue 09:00-12:00; Wed 09:00-12:00; Thu 09:00-12:00; Fri 09:00-12:00",
      },
    ]);
    expect(data.rules).toEqual({
      bufferMinutes: 0,
      minimumNoticeHours: 2,
      bookUpToDaysAhead: 30,
      googleMeetLink: true,
    });
    expect(data.summary).toContain("Consultation (30 min)");
  });

  it("uses the time zone from the settings over the calendar's", async () => {
    setSettings({ GOOGLE_CALENDAR_TIME_ZONE: "America/Sao_Paulo" });
    mockFetch([calendarRoute()]);
    const { data } = await server.call("list_event_types");
    expect(data.eventTypes[0].timeZone).toBe("America/Sao_Paulo");
  });

  it("tells the agent to hand off when a configured calendar is not in the account", async () => {
    setSettings({ GOOGLE_CALENDAR_CALENDARS: "gone@group.calendar.google.com" });
    mockFetch([]);
    const { isError, data } = await server.call("list_event_types");
    expect(isError).toBe(true);
    expect(data.code).toBe("INTERNAL");
    expect(data.message).toMatch(/not in the connected Google account/);
  });

  it("refuses to run on unreadable working hours", async () => {
    setSettings({ GOOGLE_CALENDAR_WORKING_HOURS: "whenever" });
    const calls = mockFetch([calendarRoute()]);
    const { isError, data } = await server.call("list_event_types");
    expect(isError).toBe(true);
    expect(data.message).toMatch(/Working hours/);
    expect(calls).toHaveLength(0);
  });

  it("maps a revoked connection to AUTH_FAILED", async () => {
    mockFetch([
      { path: `${BASE}/users/me/calendarList/${CAL}`, reply: () => googleError(401, "authError") },
    ]);
    const { data } = await server.call("list_event_types");
    expect(data.code).toBe("AUTH_FAILED");
    expect(data.message).toMatch(/Reconnect/);
  });
});

describe("get_available_slots", () => {
  it("returns free times grouped by day, minus busy time and notice", async () => {
    const calls = mockFetch([
      calendarRoute(),
      {
        method: "POST",
        path: `${BASE}/freeBusy`,
        reply: freeBusyReply({
          [CAL]: [{ start: "2026-12-08T10:00:00Z", end: "2026-12-08T11:00:00Z" }],
        }),
      },
    ]);
    const { isError, data } = await server.call("get_available_slots", {
      start: "today",
      end: "2026-12-08",
    });
    expect(isError).toBe(false);
    // Today: 09:00 now + 2 h notice → from 11:00. Tomorrow: 10:00-11:00 busy.
    expect(data.days.map((d) => [d.date, d.slots.map((s) => s.time)])).toEqual([
      ["2026-12-07", ["11:00", "11:30"]],
      ["2026-12-08", ["09:00", "09:30", "11:00", "11:30"]],
    ]);
    expect(data.days[0].slots[0].start).toBe("2026-12-07T11:00:00.000Z");
    expect(data.timeZone).toBe("Europe/Lisbon");

    const fb = calls.find((c) => c.path.endsWith("/freeBusy"));
    expect(fb.body.items).toEqual([{ id: CAL }]);
    expect(fb.body.timeMin).toBe("2026-12-07T00:00:00.000Z");
    expect(fb.body.timeMax).toBe("2026-12-09T00:00:00.000Z");
  });

  it("never returns busy event details, only free times", async () => {
    mockFetch([
      calendarRoute(),
      {
        method: "POST",
        path: `${BASE}/freeBusy`,
        reply: freeBusyReply({
          [CAL]: [{ start: "2026-12-08T09:00:00Z", end: "2026-12-08T12:00:00Z" }],
        }),
      },
    ]);
    const { data } = await server.call("get_available_slots", {
      start: "2026-12-08",
      end: "2026-12-08",
    });
    expect(data.days).toEqual([]);
    expect(data.summary).toMatch(/No free 30-minute times/);
  });

  it("adds the customer's local time when their zone differs", async () => {
    mockFetch([
      calendarRoute(),
      { method: "POST", path: `${BASE}/freeBusy`, reply: freeBusyReply() },
    ]);
    const { data } = await server.call("get_available_slots", {
      start: "2026-12-10",
      end: "2026-12-10",
      timeZone: "America/Sao_Paulo",
    });
    expect(data.customerTimeZone).toBe("America/Sao_Paulo");
    expect(data.days[0].slots[0]).toEqual({
      start: "2026-12-10T09:00:00.000Z",
      time: "09:00",
      customerTime: "Thu, 10 Dec 2026, 06:00",
    });
  });

  it("checks the conflict calendars too", async () => {
    setSettings({ GOOGLE_CALENDAR_CONFLICT_CALENDARS: "owner@example.com" });
    const calls = mockFetch([
      calendarRoute(),
      {
        method: "POST",
        path: `${BASE}/freeBusy`,
        reply: freeBusyReply({
          "owner@example.com": [{ start: "2026-12-10T09:00:00Z", end: "2026-12-10T11:30:00Z" }],
        }),
      },
    ]);
    const { data } = await server.call("get_available_slots", {
      start: "2026-12-10",
      end: "2026-12-10",
    });
    expect(data.days[0].slots.map((s) => s.time)).toEqual(["11:30"]);
    const items = calls
      .filter((c) => c.path.endsWith("/freeBusy"))
      .flatMap((c) => c.body.items.map((i) => i.id));
    expect(items.sort()).toEqual([CAL, "owner@example.com"].sort());
  });

  it("refuses to offer times when Google cannot report a calendar's busy time", async () => {
    mockFetch([
      calendarRoute(),
      {
        method: "POST",
        path: `${BASE}/freeBusy`,
        reply: () => ({
          calendars: { [CAL]: { errors: [{ domain: "global", reason: "notFound" }] } },
        }),
      },
    ]);
    const { isError, data } = await server.call("get_available_slots", { start: "2026-12-10" });
    expect(isError).toBe(true);
    expect(data.code).toBe("PROVIDER_REFUSED");
    expect(data.message).toMatch(/cannot be confirmed/);
  });

  it("explains the booking window instead of searching past it", async () => {
    const calls = mockFetch([calendarRoute()]);
    const { isError, data } = await server.call("get_available_slots", { start: "2027-03-01" });
    expect(isError).toBe(false);
    expect(data.days).toEqual([]);
    expect(data.summary).toMatch(/up to 30 days ahead/);
    expect(calls.some((c) => c.path.endsWith("/freeBusy"))).toBe(false);
  });

  it("clamps a past start to today and a long range to the booking window", async () => {
    const calls = mockFetch([
      calendarRoute(),
      { method: "POST", path: `${BASE}/freeBusy`, reply: freeBusyReply() },
    ]);
    await server.call("get_available_slots", { start: "2026-11-01", end: "2027-06-01" });
    const fb = calls.find((c) => c.path.endsWith("/freeBusy"));
    expect(fb.body.timeMin).toBe("2026-12-07T00:00:00.000Z");
    expect(fb.body.timeMax).toBe("2027-01-07T00:00:00.000Z");
  });

  it("lists whole days only and says where to continue", async () => {
    setSettings({
      GOOGLE_CALENDAR_SLOT_MINUTES: "15",
      GOOGLE_CALENDAR_WORKING_HOURS: "daily 09:00-12:00",
    });
    mockFetch([
      calendarRoute(),
      { method: "POST", path: `${BASE}/freeBusy`, reply: freeBusyReply() },
    ]);
    const { data } = await server.call("get_available_slots", {
      start: "2026-12-08",
      end: "2026-12-12",
    });
    // 12 slots a day, 40 max → 3 whole days.
    expect(data.days.map((d) => d.slots.length)).toEqual([12, 12, 12]);
    expect(data.truncated).toBe(true);
    expect(data.more).toMatch(/start=2026-12-11/);
  });

  it("refuses an end before the start", async () => {
    mockFetch([calendarRoute()]);
    const { data } = await server.call("get_available_slots", {
      start: "2026-12-10",
      end: "2026-12-09",
    });
    expect(data.code).toBe("BAD_INPUT");
  });

  describe("several calendars", () => {
    beforeEach(() => setSettings({ GOOGLE_CALENDAR_CALENDARS: "ana@studio.com, rui@studio.com" }));
    const routes = [
      {
        path: `${BASE}/users/me/calendarList/ana@studio.com`,
        reply: () => calendarEntry({ id: "ana@studio.com", summary: "Ana Costa" }),
      },
      {
        path: `${BASE}/users/me/calendarList/rui@studio.com`,
        reply: () => calendarEntry({ id: "rui@studio.com", summary: "Rui Lopes" }),
      },
      { method: "POST", path: `${BASE}/freeBusy`, reply: freeBusyReply() },
    ];

    it("asks which calendar when none is given", async () => {
      mockFetch(routes);
      const { data } = await server.call("get_available_slots", {});
      expect(data.code).toBe("BAD_INPUT");
      expect(data.details.choices).toEqual(["Ana Costa", "Rui Lopes"]);
    });

    it("matches a calendar by partial name", async () => {
      const calls = mockFetch(routes);
      const { data } = await server.call("get_available_slots", {
        calendar: "rui",
        start: "2026-12-10",
        end: "2026-12-10",
      });
      expect(data.calendar).toBe("Rui Lopes");
      expect(calls.find((c) => c.path.endsWith("/freeBusy")).body.items).toEqual([
        { id: "rui@studio.com" },
      ]);
    });
  });
});
