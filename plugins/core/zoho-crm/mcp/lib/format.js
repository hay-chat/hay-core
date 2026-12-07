/**
 * Shared helpers for the Zoho CRM tools: MCP responses, lenient text and
 * contact parsing, and due-date parsing.
 *
 * The tools take what a customer says ("Ana@Acme.com ", "+55 (11) 98765-4321",
 * "tomorrow", "proposal sent") and normalise it here, so the agent never has to
 * translate a request into Zoho ids and formats itself.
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

/**
 * "Ana Lima" → { First_Name: "Ana", Last_Name: "Lima" }. Zoho requires
 * Last_Name, so a single word becomes the last name.
 */
function splitName(full) {
  const parts = String(full ?? "")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (parts.length === 0) return {};
  if (parts.length === 1) return { Last_Name: parts[0] };
  return { First_Name: parts.slice(0, -1).join(" "), Last_Name: parts[parts.length - 1] };
}

/** Plain text, shortened for a summary. */
function excerpt(text, max = 280) {
  const flat = String(text ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** Drop null/undefined/empty-string/empty-array fields so the agent reads only what is there. */
function compact(object) {
  return Object.fromEntries(
    Object.entries(object).filter(
      ([, v]) => v !== undefined && v !== null && v !== "" && !(Array.isArray(v) && v.length === 0),
    ),
  );
}

// ─────────────────────────────── dates ───────────────────────────────

const pad = (n) => String(n).padStart(2, "0");
const isoDate = (d) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;

/** Today's date (YYYY-MM-DD) in `timeZone`, falling back to UTC for an unknown zone. */
function todayIn(timeZone, now = new Date()) {
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: timeZone || "UTC",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(now);
    return parts;
  } catch {
    return isoDate(now);
  }
}

const WEEKDAYS = {
  monday: 1,
  segunda: 1,
  tuesday: 2,
  terca: 2,
  wednesday: 3,
  quarta: 3,
  thursday: 4,
  quinta: 4,
  friday: 5,
  sexta: 5,
  saturday: 6,
  sabado: 6,
  sunday: 0,
  domingo: 0,
};

/**
 * "2026-12-24", "24/12/2026", "today", "tomorrow", "in 3 days", "in 2 weeks",
 * "next monday", "friday" (en/pt) → "YYYY-MM-DD", or null.
 */
function parseDate(value, todayIso) {
  const t = norm(value)
    .replace(/\bfeira\b/g, "")
    .trim();
  const today = new Date(`${todayIso}T00:00:00Z`);
  const plusDays = (n) => isoDate(new Date(today.getTime() + n * 86400000));
  if (["today", "hoje"].includes(t)) return todayIso;
  if (["tomorrow", "amanha"].includes(t)) return plusDays(1);
  const inDays = /^(?:in|em|daqui a) (\d{1,3}) (?:days?|dias?)$/.exec(t);
  if (inDays) return plusDays(Number(inDays[1]));
  const inWeeks = /^(?:in|em|daqui a) (\d{1,2}) (?:weeks?|semanas?)$/.exec(t);
  if (inWeeks) return plusDays(Number(inWeeks[1]) * 7);
  const weekday = /^(?:next |on |na |no |proxima |proximo )?([a-z]+)$/.exec(t);
  if (weekday && Object.prototype.hasOwnProperty.call(WEEKDAYS, weekday[1])) {
    const diff = (WEEKDAYS[weekday[1]] - today.getUTCDay() + 7) % 7 || 7;
    return plusDays(diff);
  }
  let match = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value).trim());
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
 * A date the customer said, as YYYY-MM-DD in the CRM's time zone. Empty →
 * `fallback` ("tomorrow" for follow-ups). Throws BAD_INPUT when unreadable.
 */
function readDate(value, { field, timeZone, fallback, now } = {}) {
  const raw = clean(value) ?? fallback;
  if (!raw) return undefined;
  const day = parseDate(raw, todayIn(timeZone, now));
  if (!day) {
    throw toolError(
      "BAD_INPUT",
      `Could not read "${value}" as a date. Use YYYY-MM-DD, DD/MM/YYYY, "today", "tomorrow", ` +
        `"in 3 days" or a weekday.`,
      { details: { field } },
    );
  }
  return day;
}

module.exports = {
  ok,
  handle,
  norm,
  matchByName,
  cleanEmail,
  cleanPhone,
  clean,
  splitName,
  excerpt,
  compact,
  parseDate,
  readDate,
  todayIn,
};
