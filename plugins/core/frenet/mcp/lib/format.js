/**
 * Shared helpers for the Frenet tools: MCP responses, CEP validation, Brazilian
 * number and date parsing.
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

/** Lower case without accents or extra spaces, for lenient matching. */
function fold(value) {
  return String(value ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * A CEP as the 8 digits Frenet expects. Accepts "01310-100", "01.310-100",
 * " 01310100 ". Refuses anything else with BAD_INPUT naming the field.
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

/**
 * A number from what a person or Frenet wrote: 129.9, "129,90", "R$ 1.299,90",
 * "1,299.90", "23.45". Returns null when there is no number.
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

// TODO(verify): the OpenAPI document types EventDateTime as a plain string with
// no format. Both ISO ("2025-03-20T14:05:00") and Brazilian ("20/03/2025 14:05")
// spellings are read; a value without an offset is read as Brasília time
// (UTC-03:00, no DST since 2019).
const BRASILIA_OFFSET = "-03:00";
const HAS_OFFSET = /(Z|[+-]\d{2}:?\d{2})$/i;
const BR_DATE = /^(\d{2})\/(\d{2})\/(\d{4})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?$/;

/** ISO string with an explicit offset, or null when the value is not a date. */
function toIso(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  const text = value.trim();
  const br = BR_DATE.exec(text);
  let iso;
  if (br) {
    const [, d, m, y, hh = "00", mm = "00", ss = "00"] = br;
    iso = `${y}-${m}-${d}T${hh}:${mm}:${ss}${BRASILIA_OFFSET}`;
  } else if (/^\d{4}-\d{2}-\d{2}([ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?)?/.test(text)) {
    const normal = text.replace(" ", "T");
    const withTime = /T/.test(normal) ? normal : `${normal}T00:00:00`;
    iso = HAS_OFFSET.test(withTime) ? withTime : withTime + BRASILIA_OFFSET;
  } else {
    return null;
  }
  return Number.isFinite(new Date(iso).getTime()) ? iso : null;
}

module.exports = {
  ok,
  handle,
  compact,
  fold,
  normalizeCep,
  parseNumber,
  brl,
  formatBrl,
  toIso,
  BRASILIA_OFFSET,
};
