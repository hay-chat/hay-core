/**
 * The spreadsheet, the tabs the business enabled, and a tab's rows.
 *
 *   spreadsheets.get         GET /{id}?fields=…            title, time zone, tabs (cached 60 s)
 *   spreadsheets.values.get  GET /{id}/values/{range}      a tab's rows, formatted as shown
 *   values.batchGet          GET /{id}/values:batchGet     the header row of several tabs
 *
 * Row 1 of a tab is its header row: columns are named by their header. Columns
 * without a header, and hidden columns, are never read or written.
 *
 * Docs: https://developers.google.com/workspace/sheets/api/reference/rest/v4/spreadsheets/get,
 * https://developers.google.com/workspace/sheets/api/reference/rest/v4/spreadsheets.values/get,
 * https://developers.google.com/workspace/sheets/api/reference/rest/v4/spreadsheets.values/batchGet
 */

const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { sheetsApi } = require("./client");
const { settings } = require("./settings");
const { norm, matchByName, quoteTab } = require("./format");

const CACHE_MS = 60 * 1000;
/** Most data rows read from one tab; a support sheet bigger than this should be split. */
const MAX_ROWS = 5000;

let metaCache = null;

function resetCaches() {
  metaCache = null;
}

const spreadsheetPath = () => {
  const id = settings().spreadsheetId;
  if (!id) throw toolError("INTERNAL", "Google Sheets has no spreadsheet configured.");
  return `/${encodeURIComponent(id)}`;
};

/** `{ title, url, timeZone, tabs: [{ title, sheetId }] }`, cached for 60 seconds. */
async function spreadsheetMeta() {
  if (metaCache && metaCache.at > Date.now() - CACHE_MS) return metaCache.value;
  const res = await sheetsApi("GET", spreadsheetPath(), {
    query: { fields: "spreadsheetUrl,properties(title,timeZone),sheets.properties(sheetId,title)" },
  });
  const value = {
    title: (res && res.properties && res.properties.title) || "",
    url: (res && res.spreadsheetUrl) || "",
    timeZone: (res && res.properties && res.properties.timeZone) || "UTC",
    tabs: ((res && res.sheets) || []).map((s) => ({
      title: s.properties.title,
      sheetId: s.properties.sheetId,
    })),
  };
  metaCache = { at: Date.now(), value };
  return value;
}

/**
 * The enabled tabs: `{ tabs: [{ title, sheetId, canAppend, writable: Set }],
 * problems: string[], meta }`. Every tab named in any setting is readable.
 */
async function enabledTabs() {
  const meta = await spreadsheetMeta();
  const s = settings();
  const byTitle = new Map();
  const problems = [];
  const names = [
    ...s.readTabs.map((name) => ({ name })),
    ...s.appendTabs.map((name) => ({ name, append: true })),
    ...[...s.writableColumns.values()].map((w) => ({ name: w.tab, writable: w.columns })),
  ];
  for (const { name, append, writable } of names) {
    const tab = meta.tabs.find((t) => norm(t.title) === norm(name));
    if (!tab) {
      problems.push(`The spreadsheet has no tab called "${name}".`);
      continue;
    }
    const entry = byTitle.get(tab.title) || { ...tab, canAppend: false, writable: new Set() };
    if (append) entry.canAppend = true;
    if (writable) writable.forEach((c) => entry.writable.add(c));
    byTitle.set(tab.title, entry);
  }
  return { tabs: [...byTitle.values()], problems: [...new Set(problems)], meta };
}

/**
 * The enabled tab the agent means. With no name and one usable tab, that one.
 * `need`: "read" (any enabled tab), "append" or "update".
 */
async function pickTab(query, need = "read") {
  const { tabs, problems } = await enabledTabs();
  const usable = (t) =>
    need === "append" ? t.canAppend : need === "update" ? t.writable.size > 0 : true;
  const pool = tabs.filter(usable);
  const names = (list) => list.map((t) => t.title).join(", ") || "none";

  if (!tabs.length) {
    throw toolError(
      "PRECONDITION",
      "No tab of the spreadsheet is enabled for the assistant yet. The business must list the tabs " +
        "in the Google Sheets plugin settings." +
        (problems.length ? ` ${problems.join(" ")}` : ""),
    );
  }
  if (!String(query || "").trim()) {
    if (pool.length === 1) return pool[0];
    throw toolError("BAD_INPUT", `Say which tab to use: ${names(pool)}.`, {
      details: { tabs: pool.map((t) => t.title) },
    });
  }
  const { match, candidates } = matchByName(tabs, query, (t) => t.title);
  if (!match) {
    if (candidates.length) {
      throw toolError("BAD_INPUT", `Several tabs match "${query}": ${names(candidates)}. Which one?`);
    }
    throw toolError(
      "PRECONDITION",
      `"${query}" is not a tab the assistant may use. Enabled tabs: ${names(tabs)}.`,
    );
  }
  if (!usable(match)) {
    const what = need === "append" ? "add rows to" : "change rows in";
    throw toolError(
      "PRECONDITION",
      `The business did not allow the assistant to ${what} ${match.title}. ` +
        (pool.length ? `Tabs it may ${what}: ${names(pool)}.` : "Hand the request to the team instead."),
    );
  }
  return match;
}

/** Header cells → `[{ name, index }]`, skipping blank and hidden headers and repeats. */
function columnsOf(headerRow) {
  const { hidden } = settings();
  const seen = new Set();
  const columns = [];
  (headerRow || []).forEach((cell, index) => {
    const name = String(cell ?? "").trim();
    const key = norm(name);
    if (!key || hidden.has(key) || seen.has(key)) return;
    seen.add(key);
    columns.push({ name, index });
  });
  return columns;
}

/**
 * The customer email column, if the business named one and the header row has it.
 * Read from the raw header, so a hidden owner column still limits rows to their owner.
 */
function ownerOf(headerRow) {
  const { ownerColumn } = settings();
  if (!ownerColumn) return null;
  const index = (headerRow || []).findIndex((cell) => norm(cell) === ownerColumn);
  return index < 0 ? null : { name: String(headerRow[index]).trim(), index };
}

/** Header rows of several tabs in one request: Map(title → { columns, owner }). */
async function headersOf(tabs) {
  if (!tabs.length) return new Map();
  const res = await sheetsApi("GET", `${spreadsheetPath()}/values:batchGet`, {
    query: { ranges: tabs.map((t) => `${quoteTab(t.title)}!1:1`) },
  });
  const ranges = (res && res.valueRanges) || [];
  return new Map(
    tabs.map((t, i) => {
      const header = ((ranges[i] || {}).values || [])[0];
      return [t.title, { columns: columnsOf(header), owner: ownerOf(header) }];
    }),
  );
}

/**
 * A tab's visible columns, owner column and data rows:
 * `{ columns, owner, rows: [{ row, cells }], truncated }`.
 * `row` is the sheet's row number (2 = first data row). Blank rows are skipped.
 */
async function loadTab(tab) {
  const res = await sheetsApi(
    "GET",
    `${spreadsheetPath()}/values/${encodeURIComponent(`${quoteTab(tab.title)}!1:${MAX_ROWS + 1}`)}`,
  );
  const values = (res && res.values) || [];
  const columns = columnsOf(values[0]);
  const rows = [];
  for (let i = 1; i < values.length; i += 1) {
    const cells = values[i] || [];
    if (cells.some((c) => String(c ?? "").trim())) rows.push({ row: i + 1, cells });
  }
  // A full read may mean more rows below.
  return { columns, owner: ownerOf(values[0]), rows, truncated: values.length > MAX_ROWS };
}

/** A visible column by header. `query` empty: the first visible column. */
function pickColumn(tab, columns, query) {
  if (!columns.length) {
    throw toolError("PRECONDITION", `${tab.title} has no header row, so its columns have no names.`);
  }
  if (!String(query || "").trim()) return columns[0];
  if (settings().hidden.has(norm(query))) {
    throw toolError("PRECONDITION", `The column "${query}" is not available to the assistant.`);
  }
  const { match, candidates } = matchByName(columns, query, (c) => c.name);
  if (match) return match;
  const list = (candidates.length ? candidates : columns).map((c) => c.name).join(", ");
  throw toolError(
    "BAD_INPUT",
    candidates.length
      ? `Several columns of ${tab.title} match "${query}": ${list}. Which one?`
      : `${tab.title} has no column "${query}". Columns: ${list}.`,
  );
}

module.exports = {
  MAX_ROWS,
  spreadsheetPath,
  spreadsheetMeta,
  enabledTabs,
  pickTab,
  headersOf,
  loadTab,
  pickColumn,
  ownerOf,
  columnsOf,
  resetCaches,
};
