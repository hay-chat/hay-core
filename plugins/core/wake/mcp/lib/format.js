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

/** Wake money fields are numbers in BRL; "12.30", or null when absent. */
function money(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n.toFixed(2) : null;
}

/** A non-empty trimmed string, else null (Wake sends "" for unset fields). */
function text(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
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

module.exports = { toolError, ok, fail, money, text, fold, READ };
