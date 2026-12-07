/**
 * The plugin settings, as the worker passes them in env (see src/index.ts).
 *
 *   GOOGLE_SHEETS_SPREADSHEET_ID     the spreadsheet (Hay.chat's own, or the one pasted)
 *   GOOGLE_SHEETS_TABS               tabs the assistant may read, one per line or ";"
 *   GOOGLE_SHEETS_APPEND_TABS        tabs it may add rows to (readable too)
 *   GOOGLE_SHEETS_WRITABLE_COLUMNS   "Tab: Column, Column" lines: what it may change
 *   GOOGLE_SHEETS_OWNER_COLUMN       header of the customer's email column (optional)
 *   GOOGLE_SHEETS_HIDDEN_COLUMNS     headers never read, searched or written, comma-separated
 */

const { norm } = require("./format");

const lines = (raw) =>
  String(raw || "")
    .split(/[\n;]+/)
    .map((s) => s.trim())
    .filter(Boolean);

const commaList = (raw) =>
  String(raw || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

/** "Tab: Column, Column" lines → Map(normalised tab → { tab, columns: Set(normalised) }). */
function parseWritableColumns(raw) {
  const out = new Map();
  for (const line of lines(raw)) {
    const sep = line.indexOf(":");
    if (sep < 0) continue;
    const tab = line.slice(0, sep).trim();
    const columns = commaList(line.slice(sep + 1)).map(norm);
    if (!tab || !columns.length) continue;
    const known = out.get(norm(tab));
    if (known) columns.forEach((c) => known.columns.add(c));
    else out.set(norm(tab), { tab, columns: new Set(columns) });
  }
  return out;
}

function settings() {
  return {
    spreadsheetId: (process.env.GOOGLE_SHEETS_SPREADSHEET_ID || "").trim(),
    readTabs: lines(process.env.GOOGLE_SHEETS_TABS),
    appendTabs: lines(process.env.GOOGLE_SHEETS_APPEND_TABS),
    writableColumns: parseWritableColumns(process.env.GOOGLE_SHEETS_WRITABLE_COLUMNS),
    ownerColumn: norm(process.env.GOOGLE_SHEETS_OWNER_COLUMN || ""),
    hidden: new Set(commaList(process.env.GOOGLE_SHEETS_HIDDEN_COLUMNS).map(norm)),
  };
}

module.exports = { settings, parseWritableColumns };
