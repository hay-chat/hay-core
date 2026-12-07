/**
 * Normalising what customers type: emails, Brazilian phone numbers, tags,
 * free-text names matched against RD Station records, and due dates.
 */

const { toolError } = require("@hay/plugin-sdk/tool-errors");

const TIME_ZONE = "America/Sao_Paulo";

/** Trimmed, lower-cased email, or null when it is not an email. */
function normalizeEmail(value) {
  if (typeof value !== "string") return null;
  const email = value.trim().toLowerCase();
  return /^[^\s@()<>]+@[^\s@()<>]+\.[^\s@()<>]+$/.test(email) ? email : null;
}

/**
 * A phone number in international form (+5511999999999), the format RD Station
 * documents for the `phone` identifier. Brazilian numbers typed without the
 * country code (10 or 11 digits with area code) get +55. Null when too short.
 */
function normalizePhone(value) {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const raw = String(value).trim();
  let digits = raw.replace(/\D/g, "").replace(/^00/, "");
  if (!raw.startsWith("+") && !raw.startsWith("00")) {
    digits = digits.replace(/^0(?=\d{10,11}$)/, ""); // trunk prefix: 011 99999-9999
    if (digits.length === 10 || digits.length === 11) digits = `55${digits}`;
  }
  return digits.length >= 10 && digits.length <= 15 ? `+${digits}` : null;
}

/**
 * The email/phone a tool identifies a contact by. Accepts either or both;
 * refuses input that is neither a valid email nor a phone number.
 */
function contactKeys({ email, phone }) {
  const e = email === undefined || email === null || email === "" ? null : normalizeEmail(email);
  const p = phone === undefined || phone === null || phone === "" ? null : normalizePhone(phone);
  if (email && !e) throw toolError("BAD_INPUT", `"${email}" is not a valid email. Ask the customer to check it.`);
  if (phone && !p) {
    throw toolError(
      "BAD_INPUT",
      `"${phone}" is not a full phone number. Ask for it with the area code (DDD), e.g. 11 98765-4321.`,
    );
  }
  if (!e && !p) {
    throw toolError("BAD_INPUT", "Give the customer's email or phone number to find their contact.");
  }
  return { email: e, phone: p };
}

/** Lower-case, accent-free, single-spaced text for lenient name matching. */
function fold(value) {
  return String(value ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

/** Tags from an array or a comma-separated string: trimmed, no empties, no duplicates. */
function parseTags(value) {
  const list = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const tag = String(item ?? "").trim();
    if (!tag || seen.has(fold(tag))) continue;
    seen.add(fold(tag));
    out.push(tag);
  }
  return out;
}

/**
 * Pick the one record whose name matches `wanted`: exact (folded) first, then a
 * unique partial match. Throws BAD_INPUT listing the options otherwise.
 */
function matchByName(records, wanted, { what, nameOf = (r) => r.name, alsoMatch = () => [] }) {
  const target = fold(wanted);
  const names = (r) => [nameOf(r), ...alsoMatch(r)].map(fold).filter(Boolean);
  const exact = records.filter((r) => names(r).includes(target));
  if (exact.length === 1) return exact[0];
  const partial = exact.length ? exact : records.filter((r) => names(r).some((n) => n.includes(target)));
  if (partial.length === 1) return partial[0];
  const options = records.map(nameOf).slice(0, 20).join(", ");
  throw toolError(
    "BAD_INPUT",
    partial.length
      ? `More than one ${what} matches "${wanted}": ${partial.map(nameOf).join(", ")}. Ask which one.`
      : `No ${what} is called "${wanted}". Options: ${options}.`,
    { details: { options: records.map(nameOf).slice(0, 20) } },
  );
}

/** Today's date (YYYY-MM-DD) in Brasília time, `offsetDays` later. */
function localDate(offsetDays = 0, now = new Date()) {
  const shifted = new Date(now.getTime() + offsetDays * 86400000);
  return new Intl.DateTimeFormat("en-CA", { timeZone: TIME_ZONE }).format(shifted);
}

/**
 * A due date as YYYY-MM-DD from "2025-03-10", "10/03/2025", "today"/"hoje",
 * "tomorrow"/"amanhã" or an ISO timestamp. Defaults to tomorrow (Brasília time).
 */
function parseDueDate(value, now = new Date()) {
  if (value === undefined || value === null || String(value).trim() === "") return localDate(1, now);
  const text = fold(value);
  if (text === "today" || text === "hoje") return localDate(0, now);
  if (text === "tomorrow" || text === "amanha") return localDate(1, now);
  let date = null;
  let m = text.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) date = `${m[1]}-${m[2]}-${m[3]}`;
  m = text.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (m) date = `${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`;
  // Reject impossible days such as 2026-02-31, which Date would roll over.
  const parsed = date ? new Date(`${date}T12:00:00Z`) : null;
  if (parsed && !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date) return date;
  throw toolError(
    "BAD_INPUT",
    `"${value}" is not a date I can read. Use YYYY-MM-DD or DD/MM/YYYY, "today" or "tomorrow".`,
  );
}

/** "HH:MM" from "9", "9h", "09:30", "14h30". Defaults to 09:00. */
function parseTime(value) {
  if (value === undefined || value === null || String(value).trim() === "") return "09:00";
  const m = String(value).trim().toLowerCase().match(/^(\d{1,2})(?:[:h](\d{2})?)?$/);
  const hour = m ? Number(m[1]) : NaN;
  const minute = m && m[2] ? Number(m[2]) : 0;
  if (!m || hour > 23 || minute > 59) {
    throw toolError("BAD_INPUT", `"${value}" is not a time I can read. Use HH:MM, e.g. 14:30.`);
  }
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

module.exports = {
  TIME_ZONE,
  normalizeEmail,
  normalizePhone,
  contactKeys,
  fold,
  parseTags,
  matchByName,
  localDate,
  parseDueDate,
  parseTime,
};
