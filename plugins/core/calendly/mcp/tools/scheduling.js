/**
 * Scheduling tools — "what can I book, when is it free, send me a link".
 *
 *   list_event_types        GET /users/me → GET /event_types
 *   get_available_slots     GET /event_types → GET /event_type_available_times
 *   create_scheduling_link  GET /event_types → POST /scheduling_links (single use)
 *
 * Names follow the Cal.com plugin so a scheduling playbook ports between the two.
 */

const { z } = require("zod");
const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { calApi } = require("../lib/client");
const {
  handle,
  norm,
  resolveTimeZone,
  parseMoment,
  addDays,
  zonedToUtc,
  formatLocal,
  localDayKey,
  formatClock,
} = require("../lib/format");
const {
  currentUser,
  listEventTypes,
  shapeEventType,
  resolveEventType,
  availableTimes,
} = require("../lib/calendly");

const DAY_MS = 24 * 60 * 60 * 1000;
/** Calendly refuses an availability range longer than 31 days. */
const MAX_RANGE_DAYS = 31;
const DEFAULT_RANGE_DAYS = 7;
const MAX_SLOTS = 30;

const EVENT_TYPE = z
  .string()
  .optional()
  .describe(
    "Which meeting, in the customer's words or as an id from list_event_types, e.g. \"30 minute " +
      'call" or "demo". Omit when the account has a single event type.',
  );
const TIME_ZONE = z
  .string()
  .optional()
  .describe(
    "IANA time zone to read and show times in, e.g. 'America/New_York'. Use the customer's when " +
      "known; defaults to the Calendly account's time zone.",
  );

function registerSchedulingTools(server) {
  server.tool(
    "list_event_types",
    "List the kinds of meeting customers can book on Calendly (name, length, location kinds, " +
      "booking page). Use it to offer the options or to check what a customer asked for exists. " +
      "get_available_slots, create_booking and create_scheduling_link accept the name directly.",
    {
      search: z
        .string()
        .optional()
        .describe('Optional words to filter by name, e.g. "demo". Omit to list all.'),
    },
    handle(async ({ search }) => {
      const types = await listEventTypes();
      const q = norm(search);
      const matching = q
        ? types.filter((et) => q.split(" ").every((t) => norm(`${et.name} ${et.slug}`).includes(t)))
        : types;
      const eventTypes = matching.map(shapeEventType);
      const summary = eventTypes.length
        ? `${eventTypes.length} kind(s) of meeting can be booked: ` +
          eventTypes.map((et) => `${et.name} (${et.durationMinutes} min)`).join(", ") +
          "."
        : q
          ? `No event type matches "${search}". ${types.length} other(s) exist: ` +
            types.map((et) => et.name).join(", ") +
            "."
          : "This Calendly account has no active event types.";
      return { eventTypes, summary };
    }),
  );

  server.tool(
    "get_available_slots",
    "Find open times for a kind of meeting. Returns UTC `start` values with the local time; " +
      "pass one exact `start` to create_booking. Defaults to the next 7 days; a range can be at " +
      "most 31 days.",
    {
      eventType: EVENT_TYPE,
      start: z
        .string()
        .optional()
        .describe(
          'Start of the search: YYYY-MM-DD, "today", "tomorrow" or ISO 8601. Default: now.',
        ),
      end: z
        .string()
        .optional()
        .describe(
          "End of the search (a date includes that whole day). Default: 7 days after start.",
        ),
      timeZone: TIME_ZONE,
    },
    handle(async ({ eventType, start, end, timeZone }) => {
      const user = await currentUser();
      const tz = resolveTimeZone(timeZone, user.timezone);
      const now = new Date();
      const et = await resolveEventType(eventType);

      const from = start ? parseMoment(start, tz, "start", now) : { date: now, dayOnly: false };
      // Calendly refuses a start in the past; a minute of margin covers the request time.
      const earliest = new Date(now.getTime() + 60 * 1000);
      const rangeStart = from.date < earliest ? earliest : from.date;

      let rangeEnd;
      if (end) {
        const to = parseMoment(end, tz, "end", now);
        rangeEnd = to.dayOnly ? zonedToUtc(addDays(to.day, 1), 0, tz) : to.date;
      } else {
        rangeEnd = new Date(rangeStart.getTime() + DEFAULT_RANGE_DAYS * DAY_MS);
      }
      if (rangeEnd <= rangeStart) {
        throw toolError(
          "BAD_INPUT",
          "The end of the search is not after its start (or the whole range is in the past). " +
            "Check the dates with the customer.",
          { details: { field: "end" } },
        );
      }
      let clamped = false;
      if (rangeEnd - rangeStart > MAX_RANGE_DAYS * DAY_MS) {
        rangeEnd = new Date(rangeStart.getTime() + MAX_RANGE_DAYS * DAY_MS);
        clamped = true;
      }

      const slots = await availableTimes(et.uri, rangeStart, rangeEnd);
      const shown = slots.slice(0, MAX_SLOTS).map((s) => ({
        start: s.start,
        local: formatLocal(s.start, tz),
        ...(s.inviteesRemaining !== null && s.inviteesRemaining > 1
          ? { spotsLeft: s.inviteesRemaining }
          : {}),
      }));

      const byDay = new Map();
      for (const s of shown) {
        const key = localDayKey(s.start, tz);
        byDay.set(key, [...(byDay.get(key) ?? []), formatClock(s.start, tz)]);
      }
      const period = `${formatLocal(rangeStart, tz)} to ${formatLocal(rangeEnd, tz)} (${tz})`;
      const summary = slots.length
        ? `${et.name}: ${slots.length} open time(s) between ${period}. ` +
          [...byDay.entries()].map(([day, times]) => `${day}: ${times.join(", ")}`).join("; ") +
          "."
        : `${et.name} has no open times between ${period}. Try a later range.`;

      const out = {
        eventType: shapeEventType(et),
        timeZone: tz,
        from: rangeStart.toISOString(),
        to: rangeEnd.toISOString(),
        slots: shown,
        summary,
        next:
          "Offer a few of these times. When the customer picks one, call create_booking with " +
          "its exact `start`, or send create_scheduling_link if they prefer to pick themselves.",
      };
      if (slots.length > shown.length) {
        out.more = `${slots.length - shown.length} more open time(s); narrow the range to see them.`;
      }
      if (clamped)
        out.note = `Calendly searches at most ${MAX_RANGE_DAYS} days at a time; the range was shortened.`;
      return out;
    }),
  );

  server.tool(
    "create_scheduling_link",
    "Create a single-use Calendly booking link for a kind of meeting and return it to send to " +
      "the customer. They pick a time themselves; the link stops working after one booking. " +
      "Use it when the customer prefers to choose, or when create_booking cannot book directly " +
      "(paid event types, plans without the Scheduling API).",
    { eventType: EVENT_TYPE },
    handle(async ({ eventType }) => {
      const et = await resolveEventType(eventType);
      let res;
      try {
        res = await calApi("POST", "/scheduling_links", {
          body: { max_event_count: 1, owner: et.uri, owner_type: "EventType" },
        });
      } catch (err) {
        // A link that may or may not exist harms nobody: asking again is safe.
        if (err?.code === "OUTCOME_UNKNOWN") {
          throw toolError("PROVIDER_DOWN", "Calendly did not answer. Try again in a moment.", {
            details: err.details,
          });
        }
        throw err;
      }
      const bookingUrl = res?.resource?.booking_url;
      if (!bookingUrl) {
        throw toolError("INTERNAL", "Calendly created the link but returned no URL. Try again.");
      }
      return {
        bookingUrl,
        eventType: shapeEventType(et),
        singleUse: true,
        summary: `Here is a one-time link to book a ${et.name}: ${bookingUrl}`,
      };
    }),
  );
}

module.exports = { registerSchedulingTools };
