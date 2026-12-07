/**
 * MCP response helpers and text helpers for the Zoho Desk tools.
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

/** Lowercase, strip accents and punctuation, collapse whitespace. */
function norm(value) {
  return String(value ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9@.+_-]+/g, " ")
    .trim();
}

/** Removes tags until none are left (`<scr<script>ipt>` cannot rebuild one in a single pass). */
function stripTags(text) {
  let out = text;
  let previous;
  do {
    previous = out;
    out = out.replace(/<[^>]*>/g, "");
  } while (out !== previous);
  return out;
}

/** Removes script and style blocks until none are left. */
function stripScriptBlocks(text) {
  let out = text;
  let previous;
  do {
    previous = out;
    out = out.replace(/<(script|style)[^>]*>[\s\S]*?<\/\1\s*>/gi, "");
  } while (out !== previous);
  return out;
}

/** Plain text from Zoho Desk HTML (thread content, article answers). `&amp;` is decoded last. */
function htmlToText(html) {
  return stripTags(
    stripScriptBlocks(String(html ?? ""))
      .replace(/<\s*br\s*\/?>/gi, "\n")
      .replace(/<\/(p|div|li|h[1-6]|tr)>/gi, "\n"),
  )
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n+/g, "\n")
    .trim();
}

function truncate(text, max) {
  const s = String(text ?? "");
  return s.length > max ? `${s.slice(0, max).trimEnd()}…` : s;
}

/** Trimmed string or undefined. */
const clean = (value) => (typeof value === "string" && value.trim() ? value.trim() : undefined);

module.exports = { ok, handle, norm, htmlToText, truncate, clean };
