/**
 * MCP responses, lenient name matching, A1 notation and safe cell values.
 */

const { toolErrorResult, toolError } = require("@hay/plugin-sdk/tool-errors");

const MAX_TEXT = 1000;
const MAX_CELL = 5000;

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

/** Same email: trimmed, case-insensitive, exact. */
const sameEmail = (a, b) =>
  Boolean(String(a ?? "").trim()) &&
  String(a).trim().toLowerCase() === String(b ?? "").trim().toLowerCase();

/**
 * Find one item by name: exact (normalised) name, then the only partial match.
 * Returns `{ match, candidates }`; `match` is null when nothing or several fit,
 * so the caller can ask instead of guessing.
 */
function matchByName(items, query, nameOf) {
  const q = norm(query);
  if (!q) return { match: null, candidates: [] };
  const exact = items.filter((it) => norm(nameOf(it)) === q);
  if (exact.length === 1) return { match: exact[0], candidates: exact };
  if (exact.length > 1) return { match: null, candidates: exact };
  const partial = items.filter((it) => norm(nameOf(it)).includes(q));
  return { match: partial.length === 1 ? partial[0] : null, candidates: partial };
}

/** 0 → "A", 25 → "Z", 26 → "AA". */
function columnLetter(index) {
  let n = index + 1;
  let letters = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    letters = String.fromCharCode(65 + rem) + letters;
    n = Math.floor((n - 1) / 26);
  }
  return letters;
}

/**
 * A tab name for A1 notation: always single-quoted, with any single quote in the
 * name doubled ('Bob''s orders'!A1). Quoting is required for names with spaces or
 * special characters (https://developers.google.com/workspace/sheets/api/guides/concepts).
 */
const quoteTab = (title) => `'${String(title).replace(/'/g, "''")}'`;

/** Row number from an A1 range such as "'Requests'!A7:F7". */
function rowOfRange(range) {
  const m = String(range || "").match(/![A-Z]+(\d+)/);
  return m ? Number(m[1]) : null;
}

/**
 * A value the agent passed, as it is written with valueInputOption=USER_ENTERED.
 *
 * USER_ENTERED parses values "as if the user typed them into the UI", so a text
 * starting with = would become a formula (and + - @ can too). Such texts, and texts
 * that start with an apostrophe, get a leading apostrophe: Sheets then stores
 * the rest as plain text. Numbers and yes/no stay typed. null or "" clears the cell.
 * https://developers.google.com/workspace/sheets/api/reference/rest/v4/ValueInputOption
 */
function safeCell(column, value) {
  if (value === null || value === undefined) return "";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw toolError("BAD_INPUT", `${column}: "${value}" is not a number.`);
    return value;
  }
  if (typeof value === "boolean") return value;
  const text = String(value);
  if (text.length > MAX_CELL) {
    throw toolError("BAD_INPUT", `${column}: the text is too long (over ${MAX_CELL} characters). Shorten it.`);
  }
  return /^[\s]*[=+\-@']/.test(text) || /^[\t\r\n]/.test(text) ? `'${text}` : text;
}

/** A cell as the agent should read it: long text cut. */
const shapeValue = (value) =>
  typeof value === "string" && value.length > MAX_TEXT ? `${value.slice(0, MAX_TEXT)}…` : value;

module.exports = {
  ok,
  handle,
  norm,
  sameEmail,
  matchByName,
  columnLetter,
  quoteTab,
  rowOfRange,
  safeCell,
  shapeValue,
};
