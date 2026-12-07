/**
 * Shared MCP response helpers and small formatters for the Bling tools.
 */

const { toolErrorResult } = require("@hay/plugin-sdk/tool-errors");

function ok(payload) {
  return { content: [{ type: "text", text: JSON.stringify(payload ?? null, null, 2) }] };
}

/**
 * Wrap a handler so its return value becomes an MCP result and every throw a
 * coded error result `{ code, retryable, message, details? }` (uncoded errors
 * become INTERNAL, so every expected failure throws a ToolError).
 */
const handle = (fn) => async (args, extra) => {
  try {
    return ok(await fn(args, extra));
  } catch (err) {
    return toolErrorResult(err);
  }
};

/** Drop null, undefined, empty-string and empty-array fields so the agent reads only what is known. */
function compact(object) {
  const out = {};
  for (const [key, value] of Object.entries(object)) {
    if (value === null || value === undefined || value === "") continue;
    if (Array.isArray(value) && value.length === 0) continue;
    out[key] = value;
  }
  return out;
}

const str = (value) => (typeof value === "string" && value.trim() ? value.trim() : null);

/** Bling writes "no date" as "0000-00-00"; anything else is kept as Bling sent it (Brasília time). */
function blingDate(value) {
  const s = str(value);
  if (!s || s.startsWith("0000-00-00")) return null;
  return s;
}

/** A Bling date/datetime ("2024-01-05" or "2024-01-05 16:40:33", Brasília time) as ISO with offset. */
function blingDateToIso(value) {
  const s = blingDate(value);
  if (!s) return null;
  const [day, time = "00:00:00"] = s.split(/[ T]/);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  return `${day}T${time.slice(0, 8)}-03:00`;
}

const brl = new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" });

/** Money for a sentence ("R$ 1.234,50"); numbers stay numbers in the structured fields. */
function money(value) {
  const n = Number(value);
  return Number.isFinite(n) ? brl.format(n) : null;
}

module.exports = { ok, handle, compact, str, blingDate, blingDateToIso, money };
