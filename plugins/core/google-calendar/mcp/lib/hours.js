/**
 * The business's working hours, written the way a person would type them in
 * the plugin settings:
 *
 *   "Mon-Fri 09:00-17:00"
 *   "Mon-Fri 9:00-12:00, 13:00-18:00; Sat 9-13"
 *   "seg-sex 08h-18h; sáb 08h-12h"          (Portuguese day names)
 *   "daily 10:00-22:00"
 *
 * Entries are separated by ";" or new lines. Days are names (English,
 * Portuguese or Spanish, any case, 3+ letters), ranges ("mon-fri", wrapping
 * like "fri-mon" works) or lists ("mon, wed, fri"). Several time ranges per
 * entry are separated by ",". A later entry for the same day adds to it.
 *
 * Returns `{ 0: [[startMin, endMin], …], …, 6: […] }` (0 = Sunday), each
 * day's ranges sorted and merged.
 */

const { parseClock } = require("./time");

/** First three letters of a day name (accents stripped) → weekday number. */
const DAY_PREFIXES = {
  sun: 0,
  dom: 0,
  mon: 1,
  seg: 1,
  lun: 1,
  tue: 2,
  ter: 2,
  mar: 2,
  wed: 3,
  qua: 3,
  mie: 3,
  thu: 4,
  qui: 4,
  jue: 4,
  fri: 5,
  sex: 5,
  vie: 5,
  sat: 6,
  sab: 6,
};
const EVERY_DAY = ["daily", "everyday", "every day", "todos os dias", "todos los dias", "all"];

/** "mon-fri", "9:00 – 17:00", "seg a sex", "9am to 5pm" (input already normalised). */
const RANGE_SEPARATOR = /\s*[-–]\s*|\s+(?:to|a|ate)\s+/;

class WorkingHoursError extends Error {}

function norm(value) {
  return String(value ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/-feira/g, "")
    .trim();
}

function dayNumber(word) {
  const key = norm(word).replace(/[^a-z]/g, "");
  if (key.length < 3 || !(key.slice(0, 3) in DAY_PREFIXES)) {
    throw new WorkingHoursError(`"${word}" is not a day of the week`);
  }
  return DAY_PREFIXES[key.slice(0, 3)];
}

function parseDays(text) {
  const t = norm(text);
  if (EVERY_DAY.includes(t)) return [0, 1, 2, 3, 4, 5, 6];
  const days = new Set();
  for (const part of t.split(/[,/&]|\s+e\s+|\s+and\s+|\s+y\s+/)) {
    const piece = part.trim();
    if (!piece) continue;
    const range = piece.split(RANGE_SEPARATOR).filter(Boolean);
    if (range.length === 2 && /[a-z]/.test(range[0]) && /[a-z]/.test(range[1])) {
      const from = dayNumber(range[0]);
      const to = dayNumber(range[1]);
      for (let d = from; ; d = (d + 1) % 7) {
        days.add(d);
        if (d === to) break;
      }
    } else {
      days.add(dayNumber(piece));
    }
  }
  if (days.size === 0) throw new WorkingHoursError(`no days in "${text}"`);
  return [...days];
}

function parseRanges(text) {
  const ranges = [];
  for (const part of text.split(",")) {
    const piece = part.trim();
    if (!piece) continue;
    const bounds = norm(piece).split(RANGE_SEPARATOR);
    const start = bounds.length === 2 ? parseClock(bounds[0]) : null;
    const end = bounds.length === 2 ? parseClock(bounds[1]) : null;
    if (start === null || end === null) {
      throw new WorkingHoursError(`"${piece}" is not a time range like 09:00-17:00`);
    }
    if (end <= start) {
      throw new WorkingHoursError(
        `"${piece}" ends before it starts (overnight hours are not supported)`,
      );
    }
    ranges.push([start, end]);
  }
  if (ranges.length === 0) throw new WorkingHoursError(`no times in "${text}"`);
  return ranges;
}

function merge(ranges) {
  const sorted = [...ranges].sort((a, b) => a[0] - b[0]);
  const out = [];
  for (const [s, e] of sorted) {
    const last = out[out.length - 1];
    if (last && s <= last[1]) last[1] = Math.max(last[1], e);
    else out.push([s, e]);
  }
  return out;
}

/**
 * @param {string} spec
 * @returns {Record<number, Array<[number, number]>>}
 * @throws {WorkingHoursError} with a message the merchant can act on
 */
function parseWorkingHours(spec) {
  const week = { 0: [], 1: [], 2: [], 3: [], 4: [], 5: [], 6: [] };
  const entries = String(spec ?? "")
    .split(/[;\n]/)
    .map((e) => e.trim())
    .filter(Boolean);
  if (entries.length === 0) throw new WorkingHoursError("working hours are empty");
  for (const entry of entries) {
    // The times start at the first digit; everything before it names the days.
    const at = entry.search(/\d/);
    if (at <= 0)
      throw new WorkingHoursError(`"${entry}" needs days and times, like "Mon-Fri 09:00-17:00"`);
    const days = parseDays(entry.slice(0, at).replace(/[:]\s*$/, ""));
    const ranges = parseRanges(entry.slice(at));
    for (const d of days) week[d].push(...ranges);
  }
  for (const d of Object.keys(week)) week[d] = merge(week[d]);
  return week;
}

const DAY_LABELS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const clock = (m) =>
  `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;

/** "Mon 09:00-17:00; Tue 09:00-17:00; …" for the agent to relay. */
function describeWorkingHours(week) {
  return [1, 2, 3, 4, 5, 6, 0]
    .filter((d) => week[d].length)
    .map((d) => `${DAY_LABELS[d]} ${week[d].map(([s, e]) => `${clock(s)}-${clock(e)}`).join(", ")}`)
    .join("; ");
}

module.exports = { parseWorkingHours, describeWorkingHours, WorkingHoursError };
