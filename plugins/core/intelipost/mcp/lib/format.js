/**
 * Shared helpers for the Intelipost tools: MCP responses, CEP validation and
 * Brazilian number parsing.
 */

const { toolError, toolErrorResult } = require("@hay/plugin-sdk/tool-errors");

function ok(payload) {
  return { content: [{ type: "text", text: JSON.stringify(payload ?? null, null, 2) }] };
}

/**
 * Wrap a handler so its return value becomes an MCP result and every throw a
 * coded error result `{ code, retryable, message, details? }`.
 */
const handle = (fn) => async (args, extra) => {
  try {
    return ok(await fn(args, extra));
  } catch (err) {
    return toolErrorResult(err);
  }
};

/** Drop null, undefined and empty-string fields so the agent reads only what is known. */
function compact(object) {
  const out = {};
  for (const [key, value] of Object.entries(object)) {
    if (value === null || value === undefined || value === "") continue;
    out[key] = value;
  }
  return out;
}

/** A trimmed non-empty string, or null. */
function clean(value) {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/**
 * A CEP as 8 digits. Accepts "01310-100", "01.310-100", " 01310100 ". Refuses
 * anything else with BAD_INPUT naming the field.
 *
 * @param {unknown} input
 * @param {string} field - the parameter name, for the message
 */
function normalizeCep(input, field = "cep") {
  const raw = String(input ?? "").trim();
  const digits = raw.replace(/[\s.\-]/g, "");
  if (!/^\d{8}$/.test(digits) || /^0{8}$/.test(digits)) {
    throw toolError(
      "BAD_INPUT",
      `"${raw.slice(0, 20)}" is not a valid CEP. A CEP has 8 digits, e.g. 01310-100. Ask the ` +
        "customer to check it.",
      { details: { field } },
    );
  }
  return digits;
}

const formatCep = (digits) => `${digits.slice(0, 5)}-${digits.slice(5)}`;

/**
 * A number from what a person wrote: 129.9, "129,90", "R$ 1.299,90",
 * "1,299.90". Returns null when there is no number.
 */
function parseNumber(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string") return null;
  let text = value.replace(/[^\d.,\-]/g, "");
  if (!/\d/.test(text)) return null;
  const lastComma = text.lastIndexOf(",");
  const lastDot = text.lastIndexOf(".");
  if (lastComma > lastDot) {
    // Brazilian: "." thousands, "," decimals.
    text = text.replace(/\./g, "").replace(",", ".");
  } else if (lastDot > lastComma && lastComma !== -1) {
    // "1,299.90": "," thousands.
    text = text.replace(/,/g, "");
  } else if (lastComma === -1 && (text.match(/\./g) || []).length > 1) {
    // "1.299.000": dots as thousands only.
    text = text.replace(/\./g, "");
  }
  const n = Number(text);
  return Number.isFinite(n) ? n : null;
}

/** Money rounded to cents, in BRL. */
function brl(amount) {
  return { amount: Math.round(amount * 100) / 100, currency: "BRL" };
}

function formatBrl(amount) {
  return `R$ ${amount.toFixed(2).replace(".", ",")}`;
}

/** "2021-09-09T21:30:08.242-03:00" → "2021-09-09" (the date as Intelipost wrote it). */
function dateOnly(iso) {
  const text = clean(iso);
  const match = text && /^(\d{4}-\d{2}-\d{2})/.exec(text);
  return match ? match[1] : null;
}

module.exports = {
  ok,
  handle,
  compact,
  clean,
  normalizeCep,
  formatCep,
  parseNumber,
  brl,
  formatBrl,
  dateOnly,
};
