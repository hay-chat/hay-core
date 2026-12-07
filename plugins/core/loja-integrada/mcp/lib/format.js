/**
 * Shared MCP response helpers.
 */

const { toolError, toolErrorResult } = require("@hay/plugin-sdk/tool-errors");

function ok(payload) {
  return { content: [{ type: "text", text: JSON.stringify(payload ?? null, null, 2) }] };
}

/**
 * Wrap anything thrown in a tool handler as an MCP error result: JSON
 * `{ code, retryable, message, details? }` from the shared plugin-SDK vocabulary.
 * Uncoded errors become INTERNAL, so every expected failure must throw a ToolError.
 */
const fail = toolErrorResult;

/** Loja Integrada money fields are decimal strings (or numbers); null when absent. */
function money(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n.toFixed(2) : null;
}

/** Strip HTML tags and collapse whitespace (product descriptions are HTML). */
function plainText(html, max = 600) {
  if (typeof html !== "string" || !html) return null;
  const text = html
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return null;
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** Lowercase, strip accents and surrounding whitespace (lenient name matching). */
function fold(s) {
  return String(s || "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .trim();
}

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

module.exports = { toolError, ok, fail, money, plainText, fold, READ, WRITE, DESTRUCTIVE };
