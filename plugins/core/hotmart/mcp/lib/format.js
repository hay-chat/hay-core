/**
 * Shared helpers for the Hotmart tools: MCP responses, dates, money and
 * lenient text matching.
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

/**
 * A Date from a Hotmart timestamp. The docs say milliseconds, but some
 * examples (subscriptions, Club users) are in seconds, and the subscription
 * write endpoints answer "YYYY-MM-DD HH:mm:ss" strings: accept all three.
 */
function toDate(value) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value === "number" || /^\d+$/.test(String(value))) {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return null;
    return new Date(n < 1e12 ? n * 1000 : n);
  }
  const s = String(value).trim();
  const d = new Date(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(s) ? s.replace(" ", "T") + "Z" : s);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** "2026-03-14" for a Hotmart timestamp, or null. */
function isoDay(value) {
  const d = toDate(value);
  return d ? d.toISOString().slice(0, 10) : null;
}

/** "BRL 197.00" */
function money(price) {
  if (!price || price.value === undefined || price.value === null) return null;
  const value = Number(price.value);
  if (!Number.isFinite(value)) return null;
  return `${price.currency_code || ""} ${value.toFixed(2)}`.trim();
}

/** Lowercase, strip accents and punctuation, collapse whitespace. */
function norm(value) {
  return String(value ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9@.]+/g, " ")
    .trim();
}

/** A transaction code as customers type it ("hp 1771-5690036014" → "HP17715690036014"). */
function cleanTransaction(raw, field = "transaction") {
  const code = String(raw || "")
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");
  if (!/^[A-Z]{2}\d{6,}$/.test(code)) {
    throw toolError(
      "BAD_INPUT",
      "That does not look like a Hotmart transaction code. It starts with two letters and " +
        "digits, like HP17715690036014, and is in the purchase confirmation email.",
      { details: { field } },
    );
  }
  return code;
}

function cleanEmail(raw, field = "email") {
  const email = String(raw || "").trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw toolError("BAD_INPUT", "That is not a valid email address. Ask the customer again.", {
      details: { field },
    });
  }
  return email;
}

/** Run `fn` over `items` with at most `limit` in flight; results keep input order. */
async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return results;
}

module.exports = {
  ok,
  handle,
  toDate,
  isoDay,
  money,
  norm,
  cleanTransaction,
  cleanEmail,
  mapLimit,
};
