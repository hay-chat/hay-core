/**
 * Shared MCP response helpers and small formatters for the Conta Azul tools.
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

const num = (value) => (typeof value === "number" && Number.isFinite(value) ? value : null);

/** The date part of a Conta Azul date or date-time ("2026-11-20" or "2026-11-20T10:00:00"). */
function day(value) {
  const s = str(value);
  return s && /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : null;
}

const brl = new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" });

/** Money for a sentence ("R$ 1.234,50"); numbers stay numbers in the structured fields. */
function money(value) {
  const n = Number(value);
  // Intl puts a no-break space after "R$"; a plain one is what the agent should relay.
  return value !== null && value !== undefined && Number.isFinite(n) ? brl.format(n).replace(/\u00a0/g, " ") : null;
}

/** Today in São Paulo (the ERP's time zone), as YYYY-MM-DD. */
function todaySaoPaulo(now = new Date()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(now);
}

/** Add days to a YYYY-MM-DD date. */
function addDays(isoDay, days) {
  const d = new Date(`${isoDay}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** Whole days from a to b (YYYY-MM-DD). */
function daysBetween(a, b) {
  return Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86400000);
}

module.exports = { ok, handle, compact, str, num, day, money, todaySaoPaulo, addDays, daysBetween };
