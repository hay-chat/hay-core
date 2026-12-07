/**
 * Shared MCP response and text helpers for the Help Scout tools.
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

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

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

/** Removes script and style blocks until none are left. */
function stripScriptBlocks(text) {
  let out = text;
  let previous;
  do {
    previous = out;
    out = out.replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, "");
  } while (out !== previous);
  return out;
}

/** Plain text from Help Scout's HTML bodies (threads, Docs articles). */
function htmlToText(html) {
  if (typeof html !== "string" || !html) return "";
  return stripTags(
    stripScriptBlocks(html)
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(p|div|li|h[1-6]|tr|blockquote)>/gi, "\n")
      .replace(/<li[^>]*>/gi, "- "),
  )
    .replace(/&(#\d+|#x[0-9a-f]+|[a-z]+);/gi, (match, entity) => {
      if (entity[0] === "#") {
        const code =
          entity[1].toLowerCase() === "x" ? parseInt(entity.slice(2), 16) : Number(entity.slice(1));
        return Number.isFinite(code) ? String.fromCodePoint(code) : match;
      }
      return ENTITIES[entity.toLowerCase()] ?? match;
    })
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Cut text to `max` characters on a word boundary, marking the cut. */
function truncate(text, max) {
  if (!text || text.length <= max) return text;
  const cut = text.slice(0, max);
  const space = cut.lastIndexOf(" ");
  return `${space > max * 0.6 ? cut.slice(0, space) : cut}…`;
}

/** Plain text → the simple HTML Help Scout renders in thread bodies (paragraphs, line breaks). */
function textToHtml(text) {
  const escaped = String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return escaped
    .split(/\n{2,}/)
    .map((paragraph) => `<p>${paragraph.replace(/\n/g, "<br>")}</p>`)
    .join("");
}

/** Lower-case, strip accents and surrounding space, for lenient name matching. */
function fold(value) {
  return String(value ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .trim()
    .toLowerCase();
}

module.exports = { ok, handle, compact, htmlToText, truncate, textToHtml, fold };
