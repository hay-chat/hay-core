/**
 * Google Calendar domain helpers shared by the tools: the bookable calendars,
 * busy time, bookable slots, and the appointments this plugin created.
 *
 * Privacy: busy time comes from the freeBusy query, which carries only start
 * and end. Appointments are only ever read back through the private extended
 * property this plugin sets on the events it creates, so other events' titles,
 * guests and notes never reach the agent.
 *
 * @see https://developers.google.com/workspace/calendar/api/v3/reference/freebusy/query
 * @see https://developers.google.com/workspace/calendar/api/v3/reference/events/list
 * @see https://developers.google.com/workspace/calendar/api/v3/reference/calendarList/get
 * @see https://developers.google.com/workspace/calendar/api/guides/extended-properties
 */

const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { digits, phoneKey, samePhone } = require("@hay/plugin-sdk/identity");
const { gcal } = require("./client");
const { computeSlots } = require("./slots");
const {
  MINUTE_MS,
  addDays,
  startOfDay,
  dayOf,
  validTimeZone,
  formatRange,
  formatClock,
  dayKey,
} = require("./time");

/** Private extended properties on every appointment this plugin books. */
const TAG = "hayBooking";
const TAG_VALUE = "1";
const EMAIL_KEY = "hayAttendeeEmail";
const PHONE_KEY = "hayAttendeePhone";
/** Last digits only: Google matches tags exactly, so this narrows the search. */
const PHONE_SEARCH_KEY = "hayAttendeePhoneKey";

function norm(value) {
  return String(value ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9@.]+/g, " ")
    .trim();
}

const enc = (id) => encodeURIComponent(id);

/**
 * The calendars the business lets the agent book into, with their names and
 * time zones from the connected account's calendar list.
 * @param {ReturnType<import("./settings").readSettings>} settings
 */
async function bookableCalendars(settings) {
  return Promise.all(
    settings.calendars.map(async (ref) => {
      let entry;
      try {
        entry = await gcal("GET", `/users/me/calendarList/${enc(ref)}`);
      } catch (err) {
        if (err?.code === "NOT_FOUND") {
          throw toolError(
            "INTERNAL",
            `The calendar "${ref}" in the Google Calendar plugin settings is not in the connected ` +
              "Google account. Booking is off until the business fixes the setting; hand the " +
              "conversation to the team.",
            { details: { setting: "Calendars" } },
          );
        }
        throw err;
      }
      const timeZone = settings.timeZone || validTimeZone(entry?.timeZone) || "UTC";
      return {
        ref,
        id: entry?.id || ref,
        name: entry?.summaryOverride || entry?.summary || ref,
        timeZone,
        accessRole: entry?.accessRole || null,
        primary: Boolean(entry?.primary),
      };
    }),
  );
}

/**
 * One calendar by name or id (lenient), or the only one. Ambiguous or unknown
 * names return the choices so the agent can ask.
 */
function pickCalendar(calendars, query) {
  if (!query || !String(query).trim()) {
    if (calendars.length === 1) return calendars[0];
    throw toolError(
      "BAD_INPUT",
      `This business books into ${calendars.length} calendars: ` +
        `${calendars.map((c) => c.name).join(", ")}. Ask the customer which one and pass it as calendar.`,
      { details: { field: "calendar", choices: calendars.map((c) => c.name) } },
    );
  }
  const q = norm(query);
  const exact = calendars.filter(
    (c) => c.ref === String(query).trim() || c.id === String(query).trim() || norm(c.name) === q,
  );
  if (exact.length === 1) return exact[0];
  const partial = calendars.filter((c) => q.split(" ").every((t) => norm(c.name).includes(t)));
  if (partial.length === 1) return partial[0];
  const choices = (partial.length ? partial : calendars).map((c) => c.name);
  throw toolError(
    "BAD_INPUT",
    `"${query}" does not name one bookable calendar. Choose one of: ${choices.join(", ")}.`,
    { details: { field: "calendar", choices } },
  );
}

/** Busy intervals of `ids` between two instants, from the freeBusy query. */
async function freeBusy(ids, timeMin, timeMax) {
  if (ids.length === 0) return [];
  const res = await gcal("POST", "/freeBusy", {
    idempotent: true,
    body: {
      timeMin: timeMin.toISOString(),
      timeMax: timeMax.toISOString(),
      items: ids.map((id) => ({ id })),
    },
  });
  const busy = [];
  for (const id of ids) {
    const entry = res?.calendars?.[id];
    if (!entry || (entry.errors && entry.errors.length)) {
      // Free time we could not confirm is not free: refuse rather than double-book.
      throw toolError(
        "PROVIDER_REFUSED",
        `Google Calendar could not report the busy times of "${id}"` +
          `${entry?.errors?.[0]?.reason ? ` (${entry.errors[0].reason})` : ""}. Availability ` +
          "cannot be confirmed; try again later or hand the conversation to the team.",
        { details: { calendar: id } },
      );
    }
    for (const b of entry.busy || []) busy.push({ start: new Date(b.start), end: new Date(b.end) });
  }
  return busy;
}

/**
 * Busy intervals of one calendar from its events, leaving one event out (the
 * appointment being moved, so it does not block its own new time). Free
 * ("transparent"), cancelled and declined events do not count, as in freeBusy.
 * Only the time fields are requested.
 */
async function busyFromEvents(calendar, timeMin, timeMax, excludeEventId) {
  const busy = [];
  let pageToken;
  do {
    const res = await gcal("GET", `/calendars/${enc(calendar.ref)}/events`, {
      query: {
        timeMin: timeMin.toISOString(),
        timeMax: timeMax.toISOString(),
        singleEvents: true,
        maxResults: 250,
        pageToken,
        fields:
          "items(id,status,transparency,start,end,attendees(self,responseStatus)),nextPageToken",
      },
    });
    for (const ev of res?.items || []) {
      if (ev.id === excludeEventId || ev.status === "cancelled") continue;
      if (ev.transparency === "transparent") continue;
      if ((ev.attendees || []).some((a) => a.self && a.responseStatus === "declined")) continue;
      const start = eventInstant(ev.start, calendar.timeZone);
      const end = eventInstant(ev.end, calendar.timeZone);
      if (start && end) busy.push({ start, end });
    }
    pageToken = res?.nextPageToken;
  } while (pageToken);
  return busy;
}

/** An event's start/end as an instant; all-day dates are local midnights. */
function eventInstant(value, tz) {
  if (value?.dateTime) return new Date(value.dateTime);
  const m = String(value?.date || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  return startOfDay({ year: Number(m[1]), month: Number(m[2]), day: Number(m[3]) }, tz);
}

/**
 * Bookable slots of `calendar` from local day `from` to `to` (inclusive),
 * against fresh busy time. `excludeEventId` frees the appointment being moved.
 */
async function slotsFor(calendar, settings, from, to, { excludeEventId, now = new Date() } = {}) {
  const tz = calendar.timeZone;
  const pad = settings.bufferMinutes * MINUTE_MS;
  const timeMin = new Date(startOfDay(from, tz).getTime() - pad);
  const timeMax = new Date(startOfDay(addDays(to, 1), tz).getTime() + pad);
  const others = settings.conflictCalendars.filter(
    (id) => id !== calendar.ref && id !== calendar.id,
  );
  const [own, conflicts] = await Promise.all([
    excludeEventId
      ? busyFromEvents(calendar, timeMin, timeMax, excludeEventId)
      : freeBusy([calendar.ref], timeMin, timeMax),
    freeBusy(others, timeMin, timeMax),
  ]);
  return computeSlots({
    from,
    to,
    tz,
    week: settings.week,
    slotMinutes: settings.slotMinutes,
    bufferMinutes: settings.bufferMinutes,
    minNoticeMinutes: settings.minNoticeMinutes,
    maxDaysAhead: settings.maxDaysAhead,
    busy: [...own, ...conflicts],
    now,
  });
}

/**
 * Throws PRECONDITION (with the free slots that day) unless `start` is a
 * bookable slot right now. Called right before every write.
 */
async function assertBookable(calendar, settings, start, options = {}) {
  const tz = calendar.timeZone;
  const day = dayOf(start, tz);
  const slots = await slotsFor(calendar, settings, day, day, options);
  const slot = slots.find((s) => s.start.getTime() === start.getTime());
  if (slot) return slot;
  const free = slots
    .slice(0, 8)
    .map((s) => ({ start: s.start.toISOString(), local: formatClock(s.start, tz) }));
  throw toolError(
    "PRECONDITION",
    `${formatRange(start, new Date(start.getTime() + settings.slotMinutes * MINUTE_MS), tz)} ` +
      "is not a bookable time (taken, outside working hours, too soon, too far ahead or not on " +
      "the slot grid). " +
      (free.length
        ? `Free that day: ${free.map((f) => f.local).join(", ")}. Offer one of those.`
        : "Nothing is free that day: call get_available_slots for other days."),
    { details: { date: dayKey(day), timeZone: tz, free } },
  );
}

/** The emails/phones an appointment belongs to, for identity checks. */
function ownersOf(event) {
  const priv = event?.extendedProperties?.private || {};
  const emails = [
    priv[EMAIL_KEY],
    ...(event.attendees || []).filter((a) => !a.organizer && !a.self).map((a) => a.email),
  ];
  return { emails: emails.filter(Boolean), phones: priv[PHONE_KEY] ? [priv[PHONE_KEY]] : [] };
}

const isOurs = (event) => event?.extendedProperties?.private?.[TAG] === TAG_VALUE;

function meetLinkOf(event) {
  if (event?.hangoutLink) return event.hangoutLink;
  const video = (event?.conferenceData?.entryPoints || []).find(
    (e) => e.entryPointType === "video",
  );
  return video?.uri || null;
}

/** What the agent needs about one appointment. */
function shapeBooking(event, calendar, customerTimeZone) {
  const start = eventInstant(event.start, calendar.timeZone);
  const end = eventInstant(event.end, calendar.timeZone);
  const attendee = (event.attendees || []).find((a) => !a.organizer && !a.self) || {};
  const out = {
    bookingUid: event.id,
    calendar: calendar.name,
    status: event.status === "cancelled" ? "cancelled" : start < new Date() ? "past" : "upcoming",
    start: start?.toISOString() ?? null,
    end: end?.toISOString() ?? null,
    when: start && end ? formatRange(start, end, calendar.timeZone) : null,
    attendeeName: attendee.displayName || null,
    attendeeEmail: attendee.email || event.extendedProperties?.private?.[EMAIL_KEY] || null,
    attendeeResponse: attendee.responseStatus || null,
    meetLink: meetLinkOf(event),
  };
  if (customerTimeZone && customerTimeZone !== calendar.timeZone && start && end) {
    out.whenForCustomer = formatRange(start, end, customerTimeZone);
  }
  return out;
}

/** Private extended properties for a new appointment. */
function bookingTags(email, phone) {
  const tags = { [TAG]: TAG_VALUE, [EMAIL_KEY]: email };
  const key = phone ? phoneKey(phone) : "";
  if (key.length === 8) {
    tags[PHONE_KEY] = digits(phone);
    tags[PHONE_SEARCH_KEY] = key;
  }
  return tags;
}

/**
 * This plugin's appointments for an email and/or phone, across the bookable
 * calendars, in time order. `when` is "upcoming" (default) or "past" (90 days).
 */
async function findBookings(
  calendars,
  { email, phone },
  { when = "upcoming", now = new Date() } = {},
) {
  const filters = [];
  if (email) filters.push({ term: `${EMAIL_KEY}=${String(email).trim().toLowerCase()}` });
  const key = phone ? phoneKey(phone) : "";
  if (key.length === 8) {
    filters.push({
      term: `${PHONE_SEARCH_KEY}=${key}`,
      matches: (event) => samePhone(event.extendedProperties?.private?.[PHONE_KEY], phone),
    });
  }
  const window =
    when === "past"
      ? {
          timeMin: new Date(now.getTime() - 90 * 24 * 60 * MINUTE_MS).toISOString(),
          timeMax: now.toISOString(),
        }
      : { timeMin: now.toISOString() };
  const found = new Map();
  await Promise.all(
    calendars.flatMap((calendar) =>
      filters.map(async ({ term, matches = () => true }) => {
        const res = await gcal("GET", `/calendars/${enc(calendar.ref)}/events`, {
          query: {
            privateExtendedProperty: [`${TAG}=${TAG_VALUE}`, term],
            singleEvents: true,
            orderBy: "startTime",
            maxResults: 50,
            ...window,
          },
        });
        for (const ev of res?.items || []) {
          if (isOurs(ev) && ev.status !== "cancelled" && matches(ev))
            found.set(`${calendar.ref}\u0000${ev.id}`, { event: ev, calendar });
        }
      }),
    ),
  );
  const list = [...found.values()].sort(
    (a, b) =>
      eventInstant(a.event.start, a.calendar.timeZone) -
      eventInstant(b.event.start, b.calendar.timeZone),
  );
  return when === "past" ? list.reverse() : list;
}

/** One of this plugin's appointments by id, looked up in each bookable calendar. */
async function getBooking(calendars, bookingUid) {
  const id = String(bookingUid ?? "").trim();
  if (!/^[a-zA-Z0-9_-]{5,1024}$/.test(id)) {
    throw toolError(
      "BAD_INPUT",
      `"${bookingUid}" is not a booking id. Use a bookingUid from list_bookings.`,
      {
        details: { field: "bookingUid" },
      },
    );
  }
  for (const calendar of calendars) {
    try {
      const event = await gcal("GET", `/calendars/${enc(calendar.ref)}/events/${enc(id)}`);
      if (event && isOurs(event) && event.status !== "cancelled") return { event, calendar };
    } catch (err) {
      if (err?.code !== "NOT_FOUND") throw err;
    }
  }
  // Same answer for "no such event" and "an event Hay did not book": nothing leaks.
  throw toolError(
    "NOT_FOUND",
    "No appointment booked through this assistant has that id. Call list_bookings to find the " +
      "customer's appointments.",
    { details: { bookingUid: id } },
  );
}

module.exports = {
  TAG,
  TAG_VALUE,
  EMAIL_KEY,
  PHONE_KEY,
  bookableCalendars,
  pickCalendar,
  freeBusy,
  busyFromEvents,
  slotsFor,
  assertBookable,
  ownersOf,
  isOurs,
  shapeBooking,
  bookingTags,
  findBookings,
  getBooking,
  meetLinkOf,
};
