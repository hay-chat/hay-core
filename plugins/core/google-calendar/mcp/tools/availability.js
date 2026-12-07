/**
 * "What can I book?" steps of the scheduling playbook. Tool names and shapes
 * follow the Cal.com plugin so scheduling playbooks work with either.
 *
 *   list_event_types     GET calendarList entry per bookable calendar
 *   get_available_slots  GET calendarList entry → POST freeBusy → working hours − busy
 */

const { z } = require("zod");
const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { handle } = require("../lib/respond");
const { readSettings } = require("../lib/settings");
const { describeWorkingHours } = require("../lib/hours");
const { bookableCalendars, pickCalendar, slotsFor } = require("../lib/calendar");
const {
  addDays,
  dayOf,
  dayKey,
  daysBetween,
  parseDay,
  formatDay,
  formatClock,
  formatLocal,
  validTimeZone,
} = require("../lib/time");

const MAX_SLOTS = 40;
const MAX_RANGE_DAYS = 31;
const DEFAULT_RANGE_DAYS = 7;

const CALENDAR = z
  .string()
  .optional()
  .describe(
    "Which bookable calendar (name or id from list_event_types). Leave out when the business has only one.",
  );

function registerAvailabilityTools(server) {
  server.tool(
    "list_event_types",
    "List what customers can book: the business's bookable Google calendars with the " +
      "appointment length, working hours, time zone and booking window (READ). Use it first " +
      "when the business has more than one calendar (e.g. one per staff member or room), then " +
      "call get_available_slots.",
    {},
    handle(async () => {
      const settings = readSettings();
      const calendars = await bookableCalendars(settings);
      const hours = describeWorkingHours(settings.week);
      return {
        eventTypes: calendars.map((c) => ({
          calendar: c.name,
          calendarId: c.id,
          title: settings.eventTitle,
          lengthInMinutes: settings.slotMinutes,
          timeZone: c.timeZone,
          workingHours: hours,
        })),
        rules: {
          bufferMinutes: settings.bufferMinutes,
          minimumNoticeHours: settings.minNoticeMinutes / 60,
          bookUpToDaysAhead: settings.maxDaysAhead,
          googleMeetLink: settings.addMeet,
        },
        summary:
          `${settings.eventTitle} (${settings.slotMinutes} min) can be booked ${hours}` +
          ` (${[...new Set(calendars.map((c) => c.timeZone))].join(", ")}), at least ` +
          `${settings.minNoticeMinutes / 60} h ahead and up to ${settings.maxDaysAhead} days ahead` +
          (calendars.length > 1 ? `, in: ${calendars.map((c) => c.name).join(", ")}.` : "."),
        next: "Ask which day suits the customer, then call get_available_slots.",
      };
    }),
  );

  server.tool(
    "get_available_slots",
    "Find the free appointment times in a date range (READ): the business's working hours " +
      "minus everything already in its Google calendar, with the buffer, minimum notice and " +
      "booking window applied. Returns times grouped by day; pass one slot's exact `start` " +
      "to create_booking or reschedule_booking. Only free times are returned, never what the " +
      "busy time is.",
    {
      calendar: CALENDAR,
      start: z
        .string()
        .optional()
        .describe('First day to search: YYYY-MM-DD, "today" or "tomorrow". Default today.'),
      end: z
        .string()
        .optional()
        .describe(
          "Last day to search (inclusive), YYYY-MM-DD. Default 7 days from start; at most 31.",
        ),
      timeZone: z
        .string()
        .optional()
        .describe(
          "The customer's IANA time zone (e.g. America/Sao_Paulo) if it differs from the " +
            "business's; each slot then also shows the customer's local time.",
        ),
    },
    handle(async (args) => {
      const settings = readSettings();
      const calendar = pickCalendar(await bookableCalendars(settings), args.calendar);
      const tz = calendar.timeZone;
      const customerTz = validTimeZone(args.timeZone);
      const now = new Date();
      const today = dayOf(now, tz);
      const lastBookable = dayOf(new Date(now.getTime() + settings.maxDaysAhead * 86_400_000), tz);

      let from = args.start ? parseDay(args.start, tz, now, "start") : today;
      let to = args.end
        ? parseDay(args.end, tz, now, "end")
        : addDays(from, DEFAULT_RANGE_DAYS - 1);
      if (daysBetween(from, to) < 0) {
        throw toolError("BAD_INPUT", "end is before start. Check the dates with the customer.", {
          details: { field: "end" },
        });
      }
      if (daysBetween(today, from) < 0) from = today;
      if (daysBetween(from, lastBookable) < 0) {
        return {
          calendar: calendar.name,
          timeZone: tz,
          days: [],
          summary:
            `Appointments can only be booked up to ${settings.maxDaysAhead} days ahead ` +
            `(until ${formatDay(lastBookable)}). Suggest an earlier date.`,
        };
      }
      if (daysBetween(to, lastBookable) < 0) to = lastBookable;
      if (daysBetween(from, to) >= MAX_RANGE_DAYS) to = addDays(from, MAX_RANGE_DAYS - 1);

      const slots = await slotsFor(calendar, settings, from, to, { now });
      const allDays = [];
      for (const slot of slots) {
        const key = dayKey(dayOf(slot.start, tz));
        let day = allDays[allDays.length - 1];
        if (!day || day.date !== key) {
          day = { date: key, label: formatDay(dayOf(slot.start, tz)), slots: [] };
          allDays.push(day);
        }
        const entry = { start: slot.start.toISOString(), time: formatClock(slot.start, tz) };
        if (customerTz && customerTz !== tz)
          entry.customerTime = formatLocal(slot.start, customerTz);
        day.slots.push(entry);
      }
      // Whole days only, so "more" can restart at the next day without losing times.
      const days = [];
      let count = 0;
      for (const day of allDays) {
        if (days.length && count + day.slots.length > MAX_SLOTS) break;
        days.push(day);
        count += day.slots.length;
      }
      const nextDay = allDays[days.length];

      const range = `${formatDay(from)} – ${formatDay(to)}`;
      let summary;
      if (slots.length === 0) {
        summary = `No free ${settings.slotMinutes}-minute times ${range} (${tz}). Try later dates.`;
      } else {
        summary =
          `${slots.length} free ${settings.slotMinutes}-minute times ${range} (${tz}). ` +
          days
            .slice(0, 3)
            .map(
              (d) =>
                `${d.label}: ${d.slots
                  .slice(0, 6)
                  .map((s) => s.time)
                  .join(", ")}`,
            )
            .join("; ") +
          ".";
      }
      return {
        calendar: calendar.name,
        timeZone: tz,
        ...(customerTz && customerTz !== tz ? { customerTimeZone: customerTz } : {}),
        lengthInMinutes: settings.slotMinutes,
        days,
        ...(nextDay
          ? {
              truncated: true,
              more: `More free times from ${nextDay.label}: call again with start=${nextDay.date}.`,
            }
          : {}),
        summary,
        next: "Offer a few times. Once the customer picks one, call create_booking with that slot's start.",
      };
    }),
  );
}

module.exports = { registerAvailabilityTools };
