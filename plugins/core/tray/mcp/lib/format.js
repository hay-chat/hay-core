/**
 * Shared MCP response helpers and Tray value helpers.
 *
 * Tray returns every scalar as a string: money is "825.39", flags are "0"/"1",
 * and empty dates are "" or "0000-00-00".
 */

const { toolError, toolErrorResult } = require("@hay/plugin-sdk/tool-errors");
const { parseTrayDate } = require("./client");

function ok(payload) {
  return { content: [{ type: "text", text: JSON.stringify(payload ?? null, null, 2) }] };
}

/**
 * Wrap anything thrown in a tool handler as an MCP error result: JSON
 * `{ code, retryable, message, details? }` from the shared plugin-SDK vocabulary.
 */
const fail = toolErrorResult;

/** Decimal string → number, null when absent or not a number. */
function money(value) {
  if (value === undefined || value === null || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** "1" / 1 / true → true. */
const flag = (value) => value === "1" || value === 1 || value === true;

/** Non-empty trimmed string, else null. */
function text(value) {
  if (value === undefined || value === null) return null;
  const s = String(value).trim();
  return s ? s : null;
}

/** A Tray date or datetime as written ("2026-12-07" / "2026-12-07 10:00:00"), null when empty. */
function date(value) {
  return parseTrayDate(value) === null ? null : String(value).trim();
}

/** Lower-case, accent-free, single-spaced: for matching names customers type. */
function fold(value) {
  return String(value ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * MCP tool annotations. `applyToolRisk` overrides them from tool-risk.js; they
 * stay here so each registration reads as what it is.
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

module.exports = { ok, fail, toolError, money, flag, text, date, fold, READ, WRITE, DESTRUCTIVE };
