/**
 * Shared MCP response helpers, text helpers and the property-time maths.
 *
 * Mews works in UTC and in "time units" (a night for a hotel): a stay's nights are the
 * time units starting at local midnight of each night, converted to UTC
 * (https://docs.mews.com/connector-api/concepts/time-units). The service's StartOffset /
 * EndOffset (ISO 8601 durations, e.g. "P0M0DT15H0M0S") give check-in after the start of
 * the first night and check-out after the end of the last night.
 */

const { toolError, toolErrorResult } = require("@hay/plugin-sdk/tool-errors");

function ok(payload) {
  return { content: [{ type: "text", text: JSON.stringify(payload ?? null, null, 2) }] };
}

/** Wrap anything thrown in a tool handler as the shared MCP error result. */
const fail = toolErrorResult;

/** Lowercase, strip accents and surrounding whitespace (lenient name matching). */
function fold(s) {
  return String(s || "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .trim();
}

/** Pick one translation from a Mews localized-text map ({ "en-US": "Double room" }). */
function localized(map, fallback = null) {
  if (typeof map === "string") return map;
  if (!map || typeof map !== "object") return fallback;
  const values = Object.entries(map).filter(([, v]) => typeof v === "string" && v.trim());
  if (!values.length) return fallback;
  const english = values.find(([k]) => k.toLowerCase().startsWith("en"));
  return (english || values[0])[1];
}

/** Money to two decimals; null when absent. */
function money(value) {
  const n = Number(value);
  return value === null || value === undefined || !Number.isFinite(n) ? null : n.toFixed(2);
}

/** Milliseconds a time zone is ahead of UTC at a given instant. */
function tzOffsetMs(timeZone, instant) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(instant));
  const get = (type) => Number(parts.find((p) => p.type === type).value);
  const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
  return asUtc - Math.floor(instant / 1000) * 1000;
}

/** UTC instant (ms) of 00:00 local time on a YYYY-MM-DD date in the property's time zone. */
function localMidnightUtc(ymd, timeZone) {
  const [y, m, d] = ymd.split("-").map(Number);
  const guess = Date.UTC(y, m - 1, d);
  const first = guess - tzOffsetMs(timeZone, guess);
  return guess - tzOffsetMs(timeZone, first);
}

/** YYYY-MM-DD of an instant in the property's time zone. */
function localDate(instant, timeZone) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(instant));
}

/** "2026-12-20 15:00" in the property's time zone; null for no value. */
function localDateTime(iso, timeZone) {
  if (!iso) return null;
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return null;
  const time = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    hourCycle: "h23",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(t));
  return `${localDate(t, timeZone)} ${time}`;
}

function addDays(ymd, days) {
  const [y, m, d] = ymd.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

function nightsBetween(arrival, departure) {
  const a = Date.parse(`${arrival}T00:00:00Z`);
  const b = Date.parse(`${departure}T00:00:00Z`);
  return Math.round((b - a) / 86400000);
}

/**
 * Parse a date the guest gave: "2026-12-20", "2026-12-20T15:00", "today", "tomorrow".
 * Returns YYYY-MM-DD in the property's time zone; BAD_INPUT otherwise.
 */
function parseDate(input, timeZone, field, now = Date.now()) {
  const raw = fold(input);
  if (raw === "today" || raw === "hoje") return localDate(now, timeZone);
  if (raw === "tomorrow" || raw === "amanha") return addDays(localDate(now, timeZone), 1);
  const match = raw.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (match) {
    const ymd = `${match[1]}-${match[2]}-${match[3]}`;
    const t = Date.parse(`${ymd}T00:00:00Z`);
    if (Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === ymd) return ymd;
  }
  throw toolError(
    "BAD_INPUT",
    `${field} "${input}" is not a date. Pass it as YYYY-MM-DD (e.g. 2026-12-20), converting ` +
      "what the guest said into the property's calendar.",
  );
}

/** ISO 8601 duration ("P0M0DT15H0M0S", "PT14H", "-PT2H") → milliseconds (days and smaller). */
function durationMs(iso) {
  if (typeof iso !== "string") return null;
  const match = iso
    .trim()
    .match(/^(-)?P(?:(\d+)Y)?(?:(\d+)M)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/);
  if (!match) return null;
  const [, sign, , , days, hours, minutes, seconds] = match;
  const ms =
    (Number(days || 0) * 86400 + Number(hours || 0) * 3600 + Number(minutes || 0) * 60 + Number(seconds || 0)) *
    1000;
  return sign ? -ms : ms;
}

/** "15:00" for an offset of 15 hours (wrapping a day). */
function clockTime(ms) {
  if (ms === null || ms === undefined) return null;
  const minutes = ((Math.round(ms / 60000) % 1440) + 1440) % 1440;
  return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
}

const READ = Object.freeze({ readOnlyHint: true, destructiveHint: false, openWorldHint: true });
const WRITE = Object.freeze({
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
});

module.exports = {
  toolError,
  ok,
  fail,
  fold,
  localized,
  money,
  tzOffsetMs,
  localMidnightUtc,
  localDate,
  localDateTime,
  addDays,
  nightsBetween,
  parseDate,
  durationMs,
  clockTime,
  READ,
  WRITE,
};
