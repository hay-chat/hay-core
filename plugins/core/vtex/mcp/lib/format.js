/**
 * Shared MCP response helpers for the VTEX tools.
 */

const { toolErrorResult } = require("@hay/plugin-sdk/tool-errors");

/** Wrap a successful result as MCP text content (pretty JSON). */
function ok(payload) {
  return { content: [{ type: "text", text: JSON.stringify(payload ?? null, null, 2) }] };
}

/** Anything thrown in a handler becomes `{ code, retryable, message, details? }`. */
const fail = toolErrorResult;

/** VTEX OMS amounts are integers in cents. */
function money(cents, currency) {
  if (cents === undefined || cents === null || !Number.isFinite(Number(cents))) return null;
  return { amount: Math.round(Number(cents)) / 100, currency: currency || null };
}

const digits = (value) => String(value ?? "").replace(/\D/g, "");

/** Trimmed non-empty string, else null. */
const text = (value) => (typeof value === "string" && value.trim() ? value.trim() : null);

/** Show only the last 3 digits of a CPF/CNPJ. */
function maskDocument(document) {
  const d = digits(document);
  if (!d) return null;
  return `${"*".repeat(Math.max(0, d.length - 3))}${d.slice(-3)}`;
}

module.exports = { ok, fail, money, digits, text, maskDocument };
