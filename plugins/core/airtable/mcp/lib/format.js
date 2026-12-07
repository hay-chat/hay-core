/**
 * MCP responses, lenient name matching and record shaping for the Airtable tools.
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
  const byId = items.find((it) => idOf(it) === raw);
  if (byId) return { match: byId, candidates: [byId] };
  const exact = items.filter((it) => norm(nameOf(it)) === q);
  if (exact.length === 1) return { match: exact[0], candidates: exact };
  if (exact.length > 1) return { match: null, candidates: exact };
  const partial = items.filter((it) => norm(nameOf(it)).includes(q));
  return { match: partial.length === 1 ? partial[0] : null, candidates: partial };
}

/** A cell value as the agent should read it: names instead of objects, long text cut. */
function shapeValue(value) {
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) return value.map(shapeValue);
  if (typeof value === "string") {
    return value.length > MAX_TEXT ? `${value.slice(0, MAX_TEXT)}…` : value;
  }
  if (typeof value !== "object") return value;
  // Attachment: { id, url, filename, ... } (URLs expire after 2 hours).
  if (typeof value.url === "string" && typeof value.filename === "string") {
    return { filename: value.filename, url: value.url };
  }
  // Collaborator: { id, email, name }.
  if (typeof value.email === "string" || typeof value.name === "string") {
    return value.name || value.email;
  }
  // AI text: { state, value, isStale }.
  if ("value" in value) return shapeValue(value.value);
  // Barcode: { text, type }.
  if (typeof value.text === "string") return value.text;
  if ("specialValue" in value) return null;
  return value;
}

/**
 * A record for the agent: id, the primary field's value as `label`, and every
 * field that is not hidden. Airtable omits empty fields from `fields`.
 */
function shapeRecord(table, record, hidden) {
  const primary = table.fields.find((f) => f.id === table.primaryFieldId);
  const fields = {};
  for (const [name, value] of Object.entries(record.fields || {})) {
    if (hidden.has(norm(name))) continue;
    fields[name] = shapeValue(value);
  }
  const label = primary && !hidden.has(norm(primary.name)) ? fields[primary.name] : undefined;
  return {
    id: record.id,
    label: label === undefined ? record.id : label,
    createdTime: record.createdTime,
    fields,
  };
}

/** "Orders (Shop)" for summaries. */
const tableLabel = (t) => `${t.name} (${t.baseName})`;

module.exports = { ok, handle, norm, matchByName, shapeValue, shapeRecord, tableLabel };
