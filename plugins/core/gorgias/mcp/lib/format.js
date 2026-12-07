/**
 * Shared MCP response helpers for the Gorgias tools.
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

/** Shorten long text for the agent, saying that it was cut. */
function clip(text, max) {
  if (typeof text !== "string") return null;
  const trimmed = text.trim();
  return trimmed.length > max ? `${trimmed.slice(0, max)}… (cut)` : trimmed;
}

/** Plain text → the HTML body Gorgias shows (escaped, line breaks kept). */
function toHtml(text) {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/\r?\n/g, "<br>");
}

module.exports = { ok, handle, compact, clip, toHtml };
