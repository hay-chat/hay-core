/**
 * MCP response helpers and lenient text matching for the Freshdesk tools.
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

/**
 * Find one item by id, exact name or a unique partial name. Returns
 * `{ match, candidates }`: `match` when exactly one item fits, otherwise the
 * partial matches so the caller can ask which one.
 */
function matchByName(items, query, namesOf) {
  const q = norm(query);
  if (!q) return { match: null, candidates: [] };
  const byId = items.find((it) => String(it.id) === String(query).trim());
  if (byId) return { match: byId, candidates: [byId] };
  const exact = items.filter((it) => namesOf(it).some((n) => norm(n) === q));
  if (exact.length === 1) return { match: exact[0], candidates: exact };
  if (exact.length > 1) return { match: null, candidates: exact };
  const partial = items.filter((it) => namesOf(it).some((n) => norm(n).includes(q)));
  if (partial.length === 1) return { match: partial[0], candidates: partial };
  return { match: null, candidates: partial };
}

/** Removes tags until none are left, so "<scr<b>ipt>" can't leave a tag behind. */
function stripTags(text) {
  let out = text;
  let previous;
  do {
    previous = out;
    out = out.replace(/<[^>]*>/g, "");
  } while (out !== previous);
  return out;
}

/** Plain text from Freshdesk HTML (notes, replies, article bodies). */
function htmlToText(html) {
  return stripTags(
    String(html ?? "")
      .replace(/<\s*br\s*\/?>/gi, "\n")
      .replace(/<\/(p|div|li|h[1-6])>/gi, "\n"),
  )
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    // &amp; last, so "&amp;lt;" stays the literal text "&lt;"
    .replace(/&amp;/g, "&")
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n+/g, "\n")
    .trim();
}

/** Escape text for the HTML `body` / `description` fields Freshdesk expects. */
function textToHtml(text) {
  return String(text ?? "")
    .trim()
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\r?\n/g, "<br>");
}

function truncate(text, max) {
  const s = String(text ?? "");
  return s.length > max ? `${s.slice(0, max).trimEnd()}…` : s;
}

module.exports = { ok, handle, norm, matchByName, htmlToText, textToHtml, truncate };
