/**
 * Shared helpers for the Calendly tools: MCP responses, lenient text matching,
 * and date/time parsing in an IANA time zone.
 *
 * The tools take what a customer says ("the 30 minute call", "tomorrow",
 * "2027-06-15 14:00") and normalise it here, so the agent never has to turn a
 * request into Calendly URIs and UTC timestamps itself.
 */

const { toolError, toolErrorResult } = require("@hay/plugin-sdk/tool-errors");

function ok(payload) {
  return { content: [{ type: "text", text: JSON.stringify(payload ?? null, null, 2) }] };
}

/**
 * Wrap a handler so every throw becomes a coded MCP error result
 * (`{ code, retryable, message, details? }`). The MCP `extra` (with core's
 * `_meta`, see lib/identity.js) is passed through.
 */
const handle = (fn) => async (args, extra) => {
  try {
    return ok(await fn(args, extra));
  } catch (err) {
    return toolErrorResult(err);
  }
};

// ─────────────────────────────── text ───────────────────────────────

/** Lowercase, strip accents and punctuation, collapse whitespace. */
function norm(value) {
  return String(value ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9@.]+/g, " ")
    .trim();
}

/**
 * Find one item by id or by name, leniently. Returns `{ match, candidates }`:
 * `match` when exactly one item fits (exact id, exact name, or the only
 * partial match), otherwise the partial matches so the caller can ask.
 *
 * @param {object[]} items
 * @param {string} query
 * @param {(item: object) => string[]} keysOf - id-like keys matched exactly
 * @param {(item: object) => string[]} namesOf - names matched leniently
 */
function matchItem(items, query, keysOf, namesOf) {
  const raw = String(query ?? "").trim();
  const q = norm(raw);
  if (!q) return { match: null, candidates: [] };
  const byKey = items.filter((it) => keysOf(it).some((k) => k && String(k) === raw));
  if (byKey.length === 1) return { match: byKey[0], candidates: byKey };
  const exact = items.filter((it) => namesOf(it).some((n) => norm(n) === q));
  if (exact.length === 1) return { match: exact[0], candidates: exact };
  const tokens = q.split(" ");
  const partial = items.filter((it) =>
    namesOf(it).some((n) => tokens.every((t) => norm(n).includes(t))),
  );
  if (partial.length === 1) return { match: partial[0], candidates: partial };
  return { match: null, candidates: exact.length ? exact : partial };
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Lenient email: trims, lowercases, rejects only what cannot be an address. */
function cleanEmail(value, field = "attendeeEmail") {
  const email = String(value ?? "")
    .trim()
    .toLowerCase();
  if (!EMAIL_RE.test(email)) {
    throw toolError(
      "BAD_INPUT",
      `"${value ?? ""}" is not an email address. Ask the customer for their email address.`,
      { details: { field } },
    );
  }
  return email;
}

// ─────────────────────────────── time ───────────────────────────────

function validTimeZone(tz) {
  if (!tz || typeof tz !== "string") return null;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz.trim() });
    return tz.trim();
  } catch {
    return null;
  }
}

/** A valid IANA zone from `asked`, else `fallback`; a bad `asked` is refused. */
function resolveTimeZone(asked, fallback, field = "timeZone") {
  if (asked === undefined || asked === null || String(asked).trim() === "") {
    return validTimeZone(fallback) || "UTC";
  }
  const tz = validTimeZone(asked);
  if (!tz) {
    throw toolError(
      "BAD_INPUT",
      `"${asked}" is not a time zone. Pass an IANA name such as America/New_York or Europe/Lisbon.`,
      { details: { field } },
    );
  }
  return tz;
}

/** Wall-clock parts of `date` in `tz`. */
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

function offsetMs(date, tz) {
  const p = zonedParts(date, tz);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(date.getTime() / 1000) * 1000;
}

/** The UTC instant of a wall-clock time in `tz` (DST-safe). */
function zonedToUtc({ year, month, day }, minutes, tz) {
  const guess = Date.UTC(year, month - 1, day, 0, minutes);
  const first = guess - offsetMs(new Date(guess), tz);
  const second = guess - offsetMs(new Date(first), tz);
  return new Date(second);
}

const RELATIVE_DAYS = { today: 0, hoje: 0, hoy: 0, tomorrow: 1, amanha: 1, manana: 1 };

function addDays({ year, month, day }, days) {
  const d = new Date(Date.UTC(year, month - 1, day + days));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

/**
 * Read a moment from what the customer or agent said:
 *  - ISO with `Z` or an offset → that instant;
 *  - "YYYY-MM-DDTHH:MM" / "YYYY-MM-DD HH:MM" → wall-clock time in `tz`;
 *  - "YYYY-MM-DD", "today", "tomorrow" → midnight in `tz` (`dayOnly: true`).
 *
 * @returns {{ date: Date, dayOnly: boolean, day: {year:number, month:number, day:number} }}
 */
function parseMoment(input, tz, field, now = new Date()) {
  const raw = String(input ?? "").trim();
  const key = norm(raw);
  if (key in RELATIVE_DAYS) {
    const today = zonedParts(now, tz);
    const day = addDays(today, RELATIVE_DAYS[key]);
    return { date: zonedToUtc(day, 0, tz), dayOnly: true, day };
  }
  if (/(z|[+-]\d{2}:?\d{2})$/i.test(raw) && /^\d{4}-\d{2}-\d{2}T/.test(raw)) {
    const date = new Date(raw);
    if (!Number.isNaN(date.getTime())) {
      const p = zonedParts(date, tz);
      return { date, dayOnly: false, day: { year: p.year, month: p.month, day: p.day } };
    }
  }
  const m = raw.match(
    /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T\s](\d{1,2}):(\d{2})(?::\d{2}(?:\.\d+)?)?)?$/,
  );
  if (m) {
    const day = { year: Number(m[1]), month: Number(m[2]), day: Number(m[3]) };
    if (m[4] === undefined) return { date: zonedToUtc(day, 0, tz), dayOnly: true, day };
    const minutes = Number(m[4]) * 60 + Number(m[5]);
    return { date: zonedToUtc(day, minutes, tz), dayOnly: false, day };
  }
  throw toolError(
    "BAD_INPUT",
    `Could not read "${raw}" as a date/time. Pass ISO 8601 (e.g. 2027-06-15T14:00:00Z, or ` +
      `2027-06-15T14:00 in the given time zone), YYYY-MM-DD, "today" or "tomorrow".`,
    { details: { field } },
  );
}

/** "Tue, 15 Jun 2027, 14:00" in `tz`. */
function formatLocal(value, tz) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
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
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: tz,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(value instanceof Date ? value : new Date(value));
}

/** "Tue, 15 Jun 2027, 14:00–14:30" in `tz`. */
function formatRange(start, end, tz) {
  return `${formatLocal(start, tz)}–${formatClock(end, tz)}`;
}

/** "2027-06-15": the calendar day of an instant in `tz`. */
function localDayKey(value, tz) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(new Date(value));
}

/** "2027-06-15T14:00:00Z": the UTC form Calendly expects (no milliseconds). */
function toUtcIso(date) {
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

module.exports = {
  ok,
  handle,
  norm,
  matchItem,
  cleanEmail,
  EMAIL_RE,
  validTimeZone,
  resolveTimeZone,
  zonedParts,
  zonedToUtc,
  addDays,
  parseMoment,
  formatLocal,
  formatClock,
  formatRange,
  localDayKey,
  toUtcIso,
};
