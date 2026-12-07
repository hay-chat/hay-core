/**
 * Small pure helpers shared by the tools: text normalisation, dates in a
 * listing's time zone, labels for Guesty's enums.
 */

/** Lower-case, accents stripped, punctuation folded to single spaces. */
function normalize(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

const OBJECT_ID_RE = /^[a-f0-9]{24}$/i;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** "2026-03-14", "2026-03-14T15:00:00Z" → "2026-03-14"; anything else → null. */
function parseDate(value) {
  const s = String(value || "").trim().slice(0, 10);
  const m = DATE_RE.exec(s);
  if (!m) return null;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.toISOString().slice(0, 10) === s ? s : null;
}

function addDays(date, days) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function daysBetween(from, to) {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000);
}

/** Today's date (YYYY-MM-DD) in a time zone; UTC when the zone is unknown. */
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

/** "2026-03-14" → "Sat 14 Mar 2026". */
function formatDay(date) {
  if (!date) return "unknown date";
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: "UTC",
    weekday: "short",
    day: "numeric",
    month: "short",
    year: "numeric",
  })
    .format(new Date(`${date}T00:00:00Z`))
    .replace(",", "");
}

function formatMoney(amount, currency) {
  if (amount === null || amount === undefined || !Number.isFinite(Number(amount))) return "amount unknown";
  return `${currency || ""} ${Number(amount).toFixed(2)}`.trim();
}

const round2 = (n) => Math.round(Number(n) * 100) / 100;

/** Clip long free text from Guesty so one listing cannot flood the reply. */
function clip(text, max = 1500) {
  const s = String(text || "").trim();
  if (!s) return null;
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

const STATUS_LABELS = {
  inquiry: "Inquiry (not booked)",
  awaiting_payment: "Awaiting payment",
  reserved: "Reserved (pending confirmation)",
  confirmed: "Confirmed",
  checked_in: "Checked in",
  checked_out: "Checked out",
  completed: "Completed",
  canceled: "Cancelled",
  declined: "Declined",
  expired: "Expired",
  closed: "Closed",
  alteration: "Being changed",
};

/** Guesty platform / source ids → the name the guest knows. */
const CHANNELS = [
  [/airbnb/, "Airbnb"],
  [/booking ?com|bookingcom/, "Booking.com"],
  [/homeaway|vrbo/, "Vrbo"],
  [/expedia/, "Expedia"],
  [/agoda/, "Agoda"],
  [/tripadvisor/, "Tripadvisor"],
  [/google/, "Google"],
  [/booking engine|bookingengine|website|direct/, "Direct booking (website)"],
  [/manual|owner/, "Direct booking"],
];

function channelLabel(...candidates) {
  for (const raw of candidates) {
    const key = normalize(raw).replace(/\s+/g, " ");
    if (!key) continue;
    const hit = CHANNELS.find(([re]) => re.test(key) || re.test(key.replace(/\s/g, "")));
    if (hit) return hit[1];
  }
  const first = candidates.find((c) => typeof c === "string" && c.trim());
  return first ? first.trim() : "Unknown channel";
}

module.exports = {
  normalize,
  OBJECT_ID_RE,
  parseDate,
  addDays,
  daysBetween,
  todayIn,
  formatDay,
  formatMoney,
  round2,
  clip,
  STATUS_LABELS,
  channelLabel,
};
