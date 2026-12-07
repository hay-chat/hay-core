/**
 * Shared helpers for the Pipedrive tools: MCP responses, lenient text and
 * contact matching, note HTML, and due-date parsing.
 *
 * The tools take what a customer says ("Ana@Acme.com ", "+55 (11) 98765-4321",
 * "tomorrow 3pm", "proposal sent") and normalise it here, so the agent never
 * has to translate a request into Pipedrive ids and formats itself.
 */

const { toolError, toolErrorResult } = require("@hay/plugin-sdk/tool-errors");

function ok(payload) {
  return { content: [{ type: "text", text: JSON.stringify(payload ?? null, null, 2) }] };
}

/**
 * Wrap a handler so every throw becomes a coded MCP error result
 * (`{ code, retryable, message, details? }`). The MCP `extra` (with core's
 * `_meta`, see lib/access.js) is passed through.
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
 * Find one item by id or name, leniently. Returns `{ match, candidates }`:
 * `match` when exactly one item fits (exact id, exact name, or the only partial
 * match); otherwise the candidates so the caller can ask.
 */
function matchByName(items, query, nameOf) {
  const q = norm(query);
  if (!q) return { match: null, candidates: [] };
  const byId = items.find((item) => String(item.id) === String(query).trim());
  if (byId) return { match: byId, candidates: [byId] };
  const exact = items.filter((item) => norm(nameOf(item)) === q);
  if (exact.length === 1) return { match: exact[0], candidates: exact };
  const tokens = q.split(" ");
  const partial = items.filter((item) => {
    const name = norm(nameOf(item));
    return tokens.every((t) => name.includes(t));
  });
  if (partial.length === 1) return { match: partial[0], candidates: partial };
  return { match: null, candidates: exact.length ? exact : partial };
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Lenient email: trims and lowercases; refuses only what cannot be an address. */
function cleanEmail(value, field = "email") {
  if (value === undefined || value === null || String(value).trim() === "") return undefined;
  const email = String(value).trim().toLowerCase();
  if (!EMAIL.test(email)) {
    throw toolError("BAD_INPUT", `"${value}" is not an email address. Ask the customer again.`, {
      details: { field },
    });
  }
  return email;
}

/** Lenient phone: keeps the customer's formatting, refuses fewer than 8 digits. */
function cleanPhone(value, field = "phone") {
  if (value === undefined || value === null || String(value).trim() === "") return undefined;
  const phone = String(value).trim();
  if (phone.replace(/\D/g, "").length < 8) {
    throw toolError(
      "BAD_INPUT",
      `"${value}" does not look like a full phone number. Ask for it with the area code.`,
      { details: { field } },
    );
  }
  return phone;
}

/** Optional trimmed text, or undefined. */
const clean = (value) =>
  value === undefined || value === null || String(value).trim() === ""
    ? undefined
    : String(value).trim();

/** Plain text (a chat summary) as the HTML Pipedrive stores notes in. */
function toNoteHtml(text) {
  const escaped = String(text ?? "")
    .trim()
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
  return escaped
    .split(/\n{2,}/)
    .map((paragraph) => `<p>${paragraph.replace(/\n/g, "<br>")}</p>`)
    .join("");
}

/** Removes tags until none are left, so "<scr<b>ipt>" can't leave a tag behind. */
function stripTags(text) {
  let out = text;
  let previous;
  do {
    previous = out;
    out = out.replace(/<[^>]*>/g, "");
  } while (out !== previous);
  return out;
}

/** A note's HTML as a short plain-text excerpt. */
function excerpt(html, max = 280) {
  const textOnly = stripTags(
    String(html ?? "")
      .replace(/<br\s*\/?>/gi, " ")
      .replace(/<\/p>/gi, " "),
  )
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
  return textOnly.length > max ? `${textOnly.slice(0, max - 1)}…` : textOnly;
}

/** Drop null/undefined/empty-array fields so the agent reads only what is there. */
function compact(object) {
  return Object.fromEntries(
    Object.entries(object).filter(
      ([, v]) => v !== undefined && v !== null && !(Array.isArray(v) && v.length === 0),
    ),
  );
}

/** "1500 EUR" for a value and currency, or undefined. */
function money(value, currency) {
  if (value === undefined || value === null || value === "") return undefined;
  return currency ? `${value} ${currency}` : String(value);
}

// ─────────────────────────────── dates ───────────────────────────────

const pad = (n) => String(n).padStart(2, "0");
const isoDate = (d) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;

/** Wall-clock parts of `instant` in `timeZone`. */
function wallClock(instant, timeZone) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(instant);
  const get = (type) => Number(parts.find((p) => p.type === type)?.value);
  return Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"));
}

/** The UTC instant of a wall-clock date and time in `timeZone`. */
function zonedToUtc(date, time, timeZone) {
  const [y, m, d] = date.split("-").map(Number);
  const [h, mi] = time.split(":").map(Number);
  const wall = Date.UTC(y, m - 1, d, h, mi);
  let guess = wall;
  for (let i = 0; i < 2; i += 1) guess = wall - (wallClock(new Date(guess), timeZone) - guess);
  return new Date(guess);
}

function validTimeZone(timeZone) {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return true;
  } catch {
    return false;
  }
}

/** "15:30", "3pm", "3:30 pm", "15h", "15h30" → "HH:MM", or null. */
function parseTime(value) {
  const t = String(value).trim().toLowerCase().replace(/\s+/g, "");
  const match = /^(\d{1,2})(?:[:h.](\d{2})?)?(am|pm)?$/.exec(t);
  if (!match) return null;
  let hour = Number(match[1]);
  const minute = Number(match[2] || 0);
  if (match[3] === "pm" && hour < 12) hour += 12;
  if (match[3] === "am" && hour === 12) hour = 0;
  if (hour > 23 || minute > 59) return null;
  return `${pad(hour)}:${pad(minute)}`;
}

/** "2026-12-24", "24/12/2026", "today", "tomorrow", "in 3 days" (en/pt) → "YYYY-MM-DD", or null. */
function parseDate(value, todayIso) {
  const t = norm(value);
  const today = new Date(`${todayIso}T00:00:00Z`);
  const plusDays = (n) => isoDate(new Date(today.getTime() + n * 86400000));
  if (["today", "hoje"].includes(t)) return todayIso;
  if (["tomorrow", "amanha"].includes(t)) return plusDays(1);
  const inDays = /^(?:in|em|daqui a) (\d{1,3}) (?:days?|dias?)$/.exec(t);
  if (inDays) return plusDays(Number(inDays[1]));
  const inWeeks = /^(?:in|em|daqui a) (\d{1,2}) (?:weeks?|semanas?)$/.exec(t);
  if (inWeeks) return plusDays(Number(inWeeks[1]) * 7);
  let match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value).trim());
  if (!match) {
    const dmy = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/.exec(String(value).trim());
    if (dmy) match = [null, dmy[3], pad(dmy[2]), pad(dmy[1])];
  }
  if (!match) return null;
  const date = `${match[1]}-${match[2]}-${match[3]}`;
  const check = new Date(`${date}T00:00:00Z`);
  return Number.isNaN(check.getTime()) || isoDate(check) !== date ? null : date;
}

/**
 * Pipedrive's `due_date` / `due_time` (UTC, "HH:MM") from what the customer
 * said. A full ISO date-time with an offset is converted as is; a date and a
 * time are read in `timeZone` (default UTC). No time → an all-day activity.
 * No date → tomorrow.
 *
 * @returns {{ dueDate: string, dueTime?: string, readAs: string }}
 */
function parseDue({ date, time, timeZone }, now = new Date()) {
  const zone = clean(timeZone) || "UTC";
  if (!validTimeZone(zone)) {
    throw toolError(
      "BAD_INPUT",
      `"${timeZone}" is not a time zone. Use an IANA name such as Europe/Lisbon or America/Sao_Paulo.`,
      { details: { field: "time_zone" } },
    );
  }

  const rawDate = clean(date);
  if (
    rawDate &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/i.test(rawDate)
  ) {
    const instant = new Date(rawDate);
    if (!Number.isNaN(instant.getTime())) {
      return {
        dueDate: isoDate(instant),
        dueTime: `${pad(instant.getUTCHours())}:${pad(instant.getUTCMinutes())}`,
        readAs: `${rawDate} (converted to UTC)`,
      };
    }
  }

  const todayInZone = isoDate(new Date(wallClock(now, zone)));
  const day = rawDate ? parseDate(rawDate, todayInZone) : parseDate("tomorrow", todayInZone);
  if (!day) {
    throw toolError(
      "BAD_INPUT",
      `Could not read "${date}" as a date. Use YYYY-MM-DD, DD/MM/YYYY, "today", "tomorrow" or "in 3 days".`,
      { details: { field: "due_date" } },
    );
  }

  const rawTime = clean(time);
  if (!rawTime) return { dueDate: day, readAs: `${day}, no set time` };
  const hhmm = parseTime(rawTime);
  if (!hhmm) {
    throw toolError("BAD_INPUT", `Could not read "${time}" as a time. Use e.g. 15:30 or 3pm.`, {
      details: { field: "due_time" },
    });
  }
  const instant = zonedToUtc(day, hhmm, zone);
  return {
    dueDate: isoDate(instant),
    dueTime: `${pad(instant.getUTCHours())}:${pad(instant.getUTCMinutes())}`,
    readAs: `${day} ${hhmm} ${zone}`,
  };
}

module.exports = {
  ok,
  handle,
  norm,
  matchByName,
  cleanEmail,
  cleanPhone,
  clean,
  toNoteHtml,
  excerpt,
  compact,
  money,
  parseDue,
  parseTime,
  parseDate,
};
