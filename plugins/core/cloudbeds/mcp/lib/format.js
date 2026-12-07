/**
 * Shared helpers for the Cloudbeds tools: MCP responses, lenient text and
 * name matching, stay dates in the property's time zone, and money.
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

/** Optional trimmed text, or undefined. */
const clean = (value) =>
  value === undefined || value === null || String(value).trim() === ""
    ? undefined
    : String(value).trim();

/** Lowercase, strip accents and punctuation, collapse whitespace. */
function norm(value) {
  return String(value ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9@.]+/g, " ")
    .trim();
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Lenient email: trims and lowercases; refuses only what cannot be an address. */
function cleanEmail(value) {
  const email = clean(value)?.toLowerCase();
  if (!email) return undefined;
  if (!EMAIL.test(email)) {
    throw toolError("BAD_INPUT", `"${value}" is not an email address. Ask the guest again.`, {
      details: { field: "email" },
    });
  }
  return email;
}

/** Drop null/undefined/empty fields so the agent reads only what is there. */
function compact(object) {
  return Object.fromEntries(
    Object.entries(object).filter(
      ([, v]) => v !== undefined && v !== null && v !== "" && !(Array.isArray(v) && v.length === 0),
    ),
  );
}

/** A number from Cloudbeds' mix of numbers and numeric strings, or undefined. */
function num(value) {
  if (value === undefined || value === null || value === "") return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

const round2 = (n) => Math.round(n * 100) / 100;

/** "241.80 EUR" for an amount and currency code, or undefined. */
function money(value, currency) {
  const n = num(value);
  if (n === undefined) return undefined;
  return currency ? `${n.toFixed(2)} ${currency}` : n.toFixed(2);
}

// ─────────────────────────────── dates ───────────────────────────────

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})/;

/** "YYYY-MM-DD" from a date or ISO date-time the agent passes; BAD_INPUT otherwise. */
function parseDate(value, field) {
  const text = clean(value);
  const match = text && ISO_DATE.exec(text);
  if (!match) {
    throw toolError(
      "BAD_INPUT",
      `${field} must be a date as YYYY-MM-DD (e.g. 2026-12-20); got "${value ?? ""}". ` +
        'Convert what the guest said ("next Friday", "20/12") to that format.',
      { details: { field } },
    );
  }
  const [, y, m, d] = match;
  const date = new Date(Date.UTC(Number(y), Number(m) - 1, Number(d)));
  if (date.getUTCMonth() !== Number(m) - 1 || date.getUTCDate() !== Number(d)) {
    throw toolError("BAD_INPUT", `${field} "${value}" is not a real date.`, { details: { field } });
  }
  return `${y}-${m}-${d}`;
}

const DAY_MS = 24 * 60 * 60 * 1000;

function addDays(isoDate, days) {
  const [y, m, d] = isoDate.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d) + days * DAY_MS).toISOString().slice(0, 10);
}

function nightsBetween(checkIn, checkOut) {
  const [a, b] = [checkIn, checkOut].map((iso) => {
    const [y, m, d] = iso.split("-").map(Number);
    return Date.UTC(y, m - 1, d);
  });
  return Math.round((b - a) / DAY_MS);
}

/** Today's date (YYYY-MM-DD) in an IANA time zone, falling back to UTC. */
function todayIn(timeZone, now = new Date()) {
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: timeZone || "UTC",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(now);
  } catch {
    return now.toISOString().slice(0, 10);
  }
}

const MAX_NIGHTS = 60;

/**
 * Check-in and check-out from `{ check_in, check_out | nights }`, refused when
 * check-in is in the past (property time) or the stay is empty or too long.
 */
function stayDates({ check_in, check_out, nights }, timeZone) {
  const checkIn = parseDate(check_in, "check_in");
  let checkOut;
  if (clean(check_out)) {
    checkOut = parseDate(check_out, "check_out");
  } else if (nights !== undefined && nights !== null && nights !== "") {
    const n = Number(nights);
    if (!Number.isInteger(n) || n < 1) {
      throw toolError("BAD_INPUT", "nights must be a whole number of at least 1.", {
        details: { field: "nights" },
      });
    }
    checkOut = addDays(checkIn, n);
  } else {
    throw toolError("BAD_INPUT", "Pass check_out (YYYY-MM-DD) or the number of nights.", {
      details: { field: "check_out" },
    });
  }
  const stayNights = nightsBetween(checkIn, checkOut);
  if (stayNights < 1) {
    throw toolError("BAD_INPUT", "check_out must be after check_in.", {
      details: { field: "check_out" },
    });
  }
  if (stayNights > MAX_NIGHTS) {
    throw toolError(
      "BAD_INPUT",
      `That is ${stayNights} nights; stays longer than ${MAX_NIGHTS} nights are arranged by the ` +
        "hotel team. Hand off to the team.",
      { details: { field: "check_out" } },
    );
  }
  const today = todayIn(timeZone);
  if (checkIn < today) {
    throw toolError(
      "BAD_INPUT",
      `check_in ${checkIn} is in the past (today is ${today} at the hotel). Ask the guest for ` +
        "the dates again.",
      { details: { field: "check_in" } },
    );
  }
  return { checkIn, checkOut, nights: stayNights };
}

module.exports = {
  ok,
  handle,
  clean,
  norm,
  cleanEmail,
  compact,
  num,
  round2,
  money,
  parseDate,
  addDays,
  nightsBetween,
  todayIn,
  stayDates,
  MAX_NIGHTS,
};
