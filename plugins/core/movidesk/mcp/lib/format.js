/**
 * MCP response helpers and text formatting for the Movidesk tools.
 */

const { toolErrorResult } = require("@hay/plugin-sdk/tool-errors");

function ok(payload) {
  return { content: [{ type: "text", text: JSON.stringify(payload ?? null, null, 2) }] };
}

/**
 * Wrap a handler so every throw becomes a coded MCP error result
 * (`{ code, retryable, message, details? }`). Uncoded errors become INTERNAL,
 * so every expected failure throws a ToolError. The MCP `extra` (with core's
 * `_meta`, see @hay/plugin-sdk/identity) is passed through.
 */
const handle = (fn) => async (args, extra) => {
  try {
    return ok(await fn(args, extra));
  } catch (err) {
    return toolErrorResult(err);
  }
};

/**
 * Escape text for an action `description`, which Movidesk reads as HTML on
 * write (and returns as plain text on read).
 */
function textToHtml(text) {
  return String(text ?? "")
    .trim()
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\r?\n/g, "<br>");
}

function truncate(text, max) {
  const s = String(text ?? "").trim();
  return s.length > max ? `${s.slice(0, max).trimEnd()}…` : s;
}

module.exports = { ok, handle, textToHtml, truncate };
