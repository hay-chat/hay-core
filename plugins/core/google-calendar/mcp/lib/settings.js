/**
 * The business's booking rules, from the plugin settings (passed as env by the
 * plugin worker). Read per call so a test can change them; a setting the
 * merchant mistyped fails every tool with a message saying which field to fix,
 * rather than booking with a guessed rule.
 *
 *   GOOGLE_CALENDAR_CALENDARS           comma/newline list of bookable calendar ids (default "primary")
 *   GOOGLE_CALENDAR_CONFLICT_CALENDARS  extra calendars whose busy time blocks every bookable one
 *   GOOGLE_CALENDAR_WORKING_HOURS       e.g. "Mon-Fri 09:00-17:00" (see hours.js)
 *   GOOGLE_CALENDAR_SLOT_MINUTES        appointment length (default 30)
 *   GOOGLE_CALENDAR_BUFFER_MINUTES      gap kept around other events (default 0)
 *   GOOGLE_CALENDAR_MIN_NOTICE_HOURS    earliest booking from now (default 2)
 *   GOOGLE_CALENDAR_MAX_DAYS_AHEAD      latest booking from now (default 30)
 *   GOOGLE_CALENDAR_TIME_ZONE           IANA zone; default is each calendar's own
 *   GOOGLE_CALENDAR_ADD_MEET            "true" to add a Google Meet link
 *   GOOGLE_CALENDAR_EVENT_TITLE         event title prefix (default "Appointment")
 */

const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { parseWorkingHours, WorkingHoursError } = require("./hours");
const { validTimeZone } = require("./time");

const DEFAULT_HOURS = "Mon-Fri 09:00-17:00";

function misconfigured(field, problem) {
  return toolError(
    "INTERNAL",
    `The Google Calendar plugin setting "${field}" is not valid (${problem}). Booking is off ` +
      "until the business fixes it in the plugin settings; hand the conversation to the team.",
    { details: { setting: field } },
  );
}

function list(value) {
  return String(value ?? "")
    .split(/[,\n]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function number(envVar, field, fallback, { min, max }) {
  const raw = (process.env[envVar] ?? "").trim();
  if (raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min || n > max) {
    throw misconfigured(field, `expected a number from ${min} to ${max}, got "${raw}"`);
  }
  return n;
}

function readSettings() {
  const env = process.env;
  let week;
  try {
    week = parseWorkingHours(env.GOOGLE_CALENDAR_WORKING_HOURS?.trim() || DEFAULT_HOURS);
  } catch (err) {
    if (err instanceof WorkingHoursError) throw misconfigured("Working hours", err.message);
    throw err;
  }
  const rawZone = (env.GOOGLE_CALENDAR_TIME_ZONE || "").trim();
  if (rawZone && !validTimeZone(rawZone)) {
    throw misconfigured("Time zone", `"${rawZone}" is not an IANA time zone like Europe/Lisbon`);
  }
  const calendars = list(env.GOOGLE_CALENDAR_CALENDARS);
  return {
    calendars: calendars.length ? calendars : ["primary"],
    conflictCalendars: list(env.GOOGLE_CALENDAR_CONFLICT_CALENDARS),
    week,
    slotMinutes: number("GOOGLE_CALENDAR_SLOT_MINUTES", "Appointment length", 30, {
      min: 5,
      max: 480,
    }),
    bufferMinutes: number("GOOGLE_CALENDAR_BUFFER_MINUTES", "Buffer", 0, { min: 0, max: 240 }),
    minNoticeMinutes:
      60 * number("GOOGLE_CALENDAR_MIN_NOTICE_HOURS", "Minimum notice", 2, { min: 0, max: 720 }),
    maxDaysAhead: number("GOOGLE_CALENDAR_MAX_DAYS_AHEAD", "Book up to", 30, {
      min: 1,
      max: 365,
    }),
    timeZone: rawZone || null,
    addMeet: /^(true|1|yes)$/i.test((env.GOOGLE_CALENDAR_ADD_MEET || "").trim()),
    eventTitle: (env.GOOGLE_CALENDAR_EVENT_TITLE || "").trim() || "Appointment",
  };
}

module.exports = { readSettings, DEFAULT_HOURS };
