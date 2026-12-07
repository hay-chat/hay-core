/**
 * Shared MCP response helpers plus Yampi-shape helpers.
 */

const { toolError, toolErrorResult } = require("@hay/plugin-sdk/tool-errors");
const { sameEmail, samePhone, digits } = require("@hay/plugin-sdk/identity");

function ok(payload) {
  return { content: [{ type: "text", text: JSON.stringify(payload ?? null, null, 2) }] };
}

/**
 * Wrap anything thrown in a tool handler as an MCP error result: JSON
 * `{ code, retryable, message, details? }` from the shared plugin-SDK vocabulary.
 * Uncoded errors become INTERNAL, so every expected failure must throw a ToolError.
 */
const fail = toolErrorResult;

/** Yampi money fields are numbers (BRL); 0 when absent. */
function num(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

/** "R$ 1.234,50"-free plain amount with two decimals, in BRL. */
function money(value) {
  return { amount: num(value).toFixed(2), currency: "BRL" };
}

/**
 * Yampi dates are PHP objects `{ date: "2025-01-01 12:00:00.000000", timezone }`
 * or plain strings. → "2025-01-01 12:00:00 America/Sao_Paulo" (or null).
 */
function when(value) {
  if (!value) return null;
  if (typeof value === "string") return value;
  if (typeof value.date === "string") {
    const zone = value.timezone ? ` ${value.timezone}` : "";
    return `${value.date.slice(0, 19)}${zone}`;
  }
  return null;
}

/** The sortable "YYYY-MM-DD HH:MM:SS" part of a Yampi date, "" when absent. */
function sortKey(value) {
  if (!value) return "";
  if (typeof value === "string") return value;
  return typeof value.date === "string" ? value.date : "";
}

/** A customer phone is an object (`full_number`, `formated_number`) or a string. */
function phoneOf(phone) {
  if (!phone) return null;
  if (typeof phone === "string") return phone;
  return phone.formated_number || phone.full_number || null;
}

/** Every representation of a phone, for identity matching. */
function phoneVariants(phone) {
  if (!phone) return [];
  if (typeof phone === "string") return [phone];
  return [phone.full_number, phone.formated_number].filter(Boolean);
}

/** CPF (11 digits) or CNPJ (14 digits), digits only; null when it is neither. */
function documentDigits(value) {
  const d = digits(value);
  return d.length === 11 || d.length === 14 ? d : null;
}

/**
 * MCP tool annotations. Core caches them from tools/list and the dashboard
 * classifies read / write / destructive from them; tool-risk.js overrides the
 * write categories.
 */
const READ = Object.freeze({ readOnlyHint: true, destructiveHint: false, openWorldHint: true });
const WRITE = Object.freeze({
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
});
const DESTRUCTIVE = Object.freeze({
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
});

module.exports = {
  toolError,
  ok,
  fail,
  num,
  money,
  when,
  sortKey,
  phoneOf,
  phoneVariants,
  documentDigits,
  sameEmail,
  samePhone,
  digits,
  READ,
  WRITE,
  DESTRUCTIVE,
};
