/**
 * Time-zone arithmetic with Intl only (no dependency): wall-clock times in the
 * business's IANA zone to UTC instants and back, DST-safe, plus lenient parsing
 * of what a customer says ("tomorrow", "2pm", "2026-12-10 14:00").
 *
 * A calendar day is `{ year, month, day }` (month 1-12). Minutes are minutes
 * after local midnight.
 */

const { toolError } = require("@hay/plugin-sdk/tool-errors");

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

function validTimeZone(tz) {
  if (!tz || typeof tz !== "string") return null;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return tz;
  } catch {
    return null;
  }
}

/** Wall-clock parts of an instant in `tz`. */
function zonedParts(date, tz) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(date);
  const get = (type) => Number(parts.find((p) => p.type === type)?.value);
  return {
    year: get("year"),
    month: get("month"),
    day: get("day"),
    hour: get("hour"),
    minute: get("minute"),
    second: get("second"),
  };
}

/** Milliseconds `tz` is ahead of UTC at `date`. */
function offsetMs(date, tz) {
  const p = zonedParts(date, tz);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(date.getTime() / 1000) * 1000;
}

/**
 * The UTC instant of a wall-clock time in `tz`, or null when that wall time
 * does not exist (skipped by a spring-forward DST change). For a time that
 * happens twice (fall-back) it returns one of the two.
 */
function zonedToUtc({ year, month, day }, minutes, tz) {
  const guess = Date.UTC(year, month - 1, day, 0, minutes);
  const first = guess - offsetMs(new Date(guess), tz);
  const second = guess - offsetMs(new Date(first), tz);
  const result = new Date(second);
  const back = zonedParts(result, tz);
  const want = new Date(guess);
  if (
    back.year !== want.getUTCFullYear() ||
    back.month !== want.getUTCMonth() + 1 ||
    back.day !== want.getUTCDate() ||
    back.hour !== want.getUTCHours() ||
    back.minute !== want.getUTCMinutes()
  ) {
    return null;
  }
  return result;
}

/** The calendar day `n` days after `day`. */
function addDays({ year, month, day }, n) {
  const d = new Date(Date.UTC(year, month - 1, day + n));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

/** 0 = Sunday … 6 = Saturday. */
function weekday({ year, month, day }) {
  return new Date(Date.UTC(year, month - 1, day)).getUTCDay();
}

function dayKey({ year, month, day }) {
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/** Days between two calendar days (b - a). */
function daysBetween(a, b) {
  return Math.round(
    (Date.UTC(b.year, b.month - 1, b.day) - Date.UTC(a.year, a.month - 1, a.day)) / DAY_MS,
  );
}

/** The calendar day an instant falls on in `tz`. */
function dayOf(date, tz) {
  const p = zonedParts(date, tz);
  return { year: p.year, month: p.month, day: p.day };
}

/** First instant of a local day (local midnight, or the first minute that exists). */
function startOfDay(day, tz) {
  for (let m = 0; m < 24 * 60; m += 15) {
    const at = zonedToUtc(day, m, tz);
    if (at) return at;
  }
  throw new Error(`No valid time on ${dayKey(day)} in ${tz}`);
}

/** Customer words for relative days, in English, Portuguese and Spanish. */
const RELATIVE_DAYS = {
  today: 0,
  hoje: 0,
  hoy: 0,
  tomorrow: 1,
  amanha: 1,
  manana: 1,
};

function norm(value) {
  return String(value ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .trim();
}

/**
 * A calendar day from "2026-12-10", "10/12/2026" (day first), "today" /
 * "tomorrow" (also pt/es), or an ISO timestamp (its day in `tz`).
 */
function parseDay(input, tz, now = new Date(), field = "date") {
  const raw = String(input ?? "").trim();
  const key = norm(raw);
  if (key in RELATIVE_DAYS) return addDays(dayOf(now, tz), RELATIVE_DAYS[key]);
  let m = raw.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (m) return checkedDay(Number(m[1]), Number(m[2]), Number(m[3]), raw, field);
  m = raw.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (m) return checkedDay(Number(m[3]), Number(m[2]), Number(m[1]), raw, field);
  if (/^\d{4}-\d{2}-\d{2}T/.test(raw) && !Number.isNaN(Date.parse(raw))) {
    return dayOf(new Date(raw), tz);
  }
  throw toolError(
    "BAD_INPUT",
    `Could not read the date "${raw}". Pass it as YYYY-MM-DD (e.g. 2026-12-10), "today" or "tomorrow".`,
    { details: { field } },
  );
}

function checkedDay(year, month, day, raw, field) {
  const d = new Date(Date.UTC(year, month - 1, day));
  if (d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) {
    throw toolError("BAD_INPUT", `"${raw}" is not a valid date.`, { details: { field } });
  }
  return { year, month, day };
}

/** Minutes after midnight from "14:00", "14h", "14h30", "2pm", "2:30 pm", "9". */
function parseClock(input) {
  const raw = norm(input).replace(/\s+/g, " ");
  const m = raw.match(/^(\d{1,2})(?:\s*[:h.]\s*(\d{2})?)?\s*(am|pm|a\.m\.|p\.m\.)?$/);
  if (!m) return null;
  let hour = Number(m[1]);
  const minute = m[2] ? Number(m[2]) : 0;
  const meridiem = m[3]?.[0];
  if (meridiem && (hour < 1 || hour > 12)) return null;
  if (meridiem === "p" && hour < 12) hour += 12;
  if (meridiem === "a" && hour === 12) hour = 0;
  if (hour > 24 || minute > 59 || (hour === 24 && minute > 0)) return null;
  return hour * 60 + minute;
}

/**
 * An appointment start from what the agent passes:
 *  - an ISO timestamp with an offset or Z ("2026-12-10T17:00:00Z"): that instant;
 *  - a local date-time without an offset ("2026-12-10T14:00", "2026-12-10 14:00"):
 *    a wall time in the business's time zone.
 */
function parseInstant(input, tz, field = "start") {
  const raw = String(input ?? "").trim();
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/i.test(raw)) {
    const date = new Date(raw);
    if (!Number.isNaN(date.getTime())) return date;
  }
  const m = raw.match(/^(\d{4}-\d{1,2}-\d{1,2})[T\s]+(.+)$/);
  if (m) {
    const day = parseDay(m[1], tz, new Date(), field);
    // "14:00:00" → "14:00": seconds carry nothing for an appointment.
    const minutes = parseClock(m[2].replace(/^(\d{1,2}:\d{2}):\d{2}(\.\d+)?$/, "$1"));
    if (minutes !== null) {
      const at = zonedToUtc(day, minutes, tz);
      if (at) return at;
      throw toolError(
        "BAD_INPUT",
        `${raw} does not exist in ${tz} (the clocks change that night). Pick another time.`,
        { details: { field } },
      );
    }
  }
  throw toolError(
    "BAD_INPUT",
    `Could not read the time "${raw}". Pass the exact "start" of a slot from get_available_slots ` +
      '(e.g. "2026-12-10T17:00:00Z"), or a local time like "2026-12-10 14:00".',
    { details: { field } },
  );
}

/** "Thu, 10 Dec 2026, 14:00" in `tz`. */
function formatLocal(value, tz) {
  const date = value instanceof Date ? value : new Date(value);
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: tz,
    weekday: "short",
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  })
    .format(date)
    .replace(" at ", ", ");
}

/** "14:00" in `tz`. */
function formatClock(value, tz) {
  const date = value instanceof Date ? value : new Date(value);
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: tz,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(date);
}

/** "Thu, 10 Dec 2026, 14:00–14:30 (Europe/Lisbon)". */
function formatRange(start, end, tz) {
  return `${formatLocal(start, tz)}–${formatClock(end, tz)} (${tz})`;
}

/** "Thu, 10 Dec 2026" for a calendar day. */
function formatDay(day) {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: "UTC",
    weekday: "short",
    day: "numeric",
    month: "short",
    year: "numeric",
  }).format(new Date(Date.UTC(day.year, day.month - 1, day.day)));
}

module.exports = {
  MINUTE_MS,
  DAY_MS,
  validTimeZone,
  zonedParts,
  zonedToUtc,
  addDays,
  weekday,
  dayKey,
  daysBetween,
  dayOf,
  startOfDay,
  parseDay,
  parseClock,
  parseInstant,
  formatLocal,
  formatClock,
  formatRange,
  formatDay,
};
