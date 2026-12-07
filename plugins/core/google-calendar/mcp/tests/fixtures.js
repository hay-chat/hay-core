/**
 * Fixtures: a business in Lisbon with one calendar, and helpers that build
 * Calendar API responses.
 */

const CAL = "primary";
const CAL_ID = "studio@example.com";
const BASE = "/calendar/v3";

const calendarEntry = (overrides = {}) => ({
  kind: "calendar#calendarListEntry",
  id: CAL_ID,
  summary: "Studio",
  timeZone: "Europe/Lisbon",
  accessRole: "owner",
  primary: true,
  ...overrides,
});

/** freeBusy answer with `busy` for every calendar asked. */
const freeBusyReply =
  (busyById = {}) =>
  (ctx) => ({
    kind: "calendar#freeBusy",
    timeMin: ctx.body.timeMin,
    timeMax: ctx.body.timeMax,
    calendars: Object.fromEntries(
      ctx.body.items.map(({ id }) => [id, { busy: busyById[id] || [] }]),
    ),
  });

/** An event this plugin booked for `email`. */
const ourEvent = (overrides = {}) => ({
  kind: "calendar#event",
  id: "evt12345",
  status: "confirmed",
  summary: "Appointment with Ana Silva",
  description: "Booked by the Hay.chat assistant for Ana Silva (ana@example.com).",
  start: { dateTime: "2026-12-10T10:00:00Z", timeZone: "Europe/Lisbon" },
  end: { dateTime: "2026-12-10T10:30:00Z", timeZone: "Europe/Lisbon" },
  attendees: [
    { email: CAL_ID, organizer: true, self: true, responseStatus: "accepted" },
    { email: "ana@example.com", displayName: "Ana Silva", responseStatus: "needsAction" },
  ],
  extendedProperties: { private: { hayBooking: "1", hayAttendeeEmail: "ana@example.com" } },
  ...overrides,
});

/** Base booking settings; tests override per case. */
function setSettings(overrides = {}) {
  const values = {
    GOOGLE_CALENDAR_ACCESS_TOKEN: "ya29.test-token",
    GOOGLE_CALENDAR_CALENDARS: CAL,
    GOOGLE_CALENDAR_CONFLICT_CALENDARS: "",
    GOOGLE_CALENDAR_WORKING_HOURS: "Mon-Fri 09:00-12:00",
    GOOGLE_CALENDAR_SLOT_MINUTES: "30",
    GOOGLE_CALENDAR_BUFFER_MINUTES: "0",
    GOOGLE_CALENDAR_MIN_NOTICE_HOURS: "2",
    GOOGLE_CALENDAR_MAX_DAYS_AHEAD: "30",
    GOOGLE_CALENDAR_TIME_ZONE: "",
    GOOGLE_CALENDAR_ADD_MEET: "",
    GOOGLE_CALENDAR_EVENT_TITLE: "",
    ...overrides,
  };
  for (const [k, v] of Object.entries(values)) process.env[k] = v;
}

module.exports = { CAL, CAL_ID, BASE, calendarEntry, freeBusyReply, ourEvent, setSettings };
