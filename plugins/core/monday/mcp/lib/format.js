/**
 * MCP responses, lenient name matching and item shaping for the monday.com tools.
 */

const { toolErrorResult } = require("@hay/plugin-sdk/tool-errors");

const MAX_TEXT = 1000;

function ok(payload) {
  return { content: [{ type: "text", text: JSON.stringify(payload ?? null, null, 2) }] };
}

/** Wrap a handler so every throw becomes a coded MCP error result. */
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
    .replace(/[^a-z0-9@.]+/g, " ")
    .trim();
}

/**
 * Find one item by id or name. Exact id, then exact (normalised) name, then the
 * only partial match. Returns `{ match, candidates }`; `match` is null when
 * nothing or several fit, so the caller can ask instead of guessing.
 */
function matchByName(items, query, nameOf, idOf = (it) => it.id) {
  const raw = String(query ?? "").trim();
  const q = norm(raw);
  if (!q) return { match: null, candidates: [] };
  const byId = items.find((it) => String(idOf(it)) === raw);
  if (byId) return { match: byId, candidates: [byId] };
  const exact = items.filter((it) => norm(nameOf(it)) === q);
  if (exact.length === 1) return { match: exact[0], candidates: exact };
  if (exact.length > 1) return { match: null, candidates: exact };
  const partial = items.filter((it) => norm(nameOf(it)).includes(q));
  return { match: partial.length === 1 ? partial[0] : null, candidates: partial };
}

const cut = (text) => {
  const s = String(text ?? "");
  return s.length > MAX_TEXT ? `${s.slice(0, MAX_TEXT)}…` : s;
};

/** "Support requests (Customer Success)" for summaries. */
const boardLabel = (board) => (board.workspace ? `${board.name} (${board.workspace})` : board.name);

/**
 * An item for the agent: id, name, board, group, and the readable text of
 * every non-hidden, non-empty column, keyed by column title.
 */
function shapeItem(board, item) {
  const titles = new Map(board.columns.map((c) => [c.id, c.title]));
  const columns = {};
  for (const cv of item.column_values || []) {
    const title = titles.get(cv.id);
    if (!title || cv.id === "name") continue; // hidden, or the name shown above
    if (cv.text === null || cv.text === undefined || cv.text === "") continue;
    columns[title] = cut(cv.text);
  }
  const out = {
    id: String(item.id),
    name: item.name,
    board: boardLabel(board),
    group: item.group ? item.group.title : undefined,
    columns,
  };
  if (item.updated_at) out.updatedAt = item.updated_at;
  if (item.url) out.url = item.url;
  return out;
}

/** Recent updates (comments) for the agent, newest first as monday returns them. */
function shapeUpdates(updates) {
  return (updates || []).map((u) => ({
    id: String(u.id),
    author: u.creator ? u.creator.name : undefined,
    at: u.created_at,
    text: cut(u.text_body ?? ""),
  }));
}

/** Plain text → the HTML monday stores in an update body (escaped, line breaks kept). */
function textToHtml(text) {
  return String(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/\r?\n/g, "<br>");
}

module.exports = { ok, handle, norm, matchByName, shapeItem, shapeUpdates, boardLabel, textToHtml };
