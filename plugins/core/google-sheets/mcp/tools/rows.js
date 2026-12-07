/**
 * Row tools: the playbook steps "look up my order/booking", "log this request",
 * "change my phone number on my booking".
 *
 *   google_sheets_find_rows   values.get the tab, match in code
 *   google_sheets_append_row  values.append (tabs the business allowed; rows per caller
 *                             capped per process, lib/append-limit.js)
 *   google_sheets_update_row  values.get the tab, find the row, values.batchUpdate
 *                             (only the columns the business listed)
 *
 * Writes use valueInputOption=USER_ENTERED so numbers and dates stay typed, and
 * every text that Sheets could read as a formula is written as text (lib/format.js
 * safeCell).
 *
 * Docs: https://developers.google.com/workspace/sheets/api/reference/rest/v4/spreadsheets.values/get,
 * https://developers.google.com/workspace/sheets/api/reference/rest/v4/spreadsheets.values/append,
 * https://developers.google.com/workspace/sheets/api/reference/rest/v4/spreadsheets.values/batchUpdate
 */

const { z } = require("zod");
const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { sheetsApi } = require("../lib/client");
const {
  norm,
  handle,
  matchByName,
  columnLetter,
  quoteTab,
  rowOfRange,
  safeCell,
  shapeValue,
} = require("../lib/format");
const {
  pickTab,
  pickColumn,
  loadTab,
  headersOf,
  spreadsheetMeta,
  spreadsheetPath,
} = require("../lib/sheet");
const { settings } = require("../lib/settings");
const { readScope, updateScope, ownerValueForNewRow, ownsRow } = require("../lib/access");
const { takeAppendSlot } = require("../lib/append-limit");

/** Headers filled with the current date and time on a new row when left empty. */
const DATE_HEADERS = new Set(["date", "data", "created", "created at", "timestamp", "criado em", "data e hora"]);

const TAB = z.string().optional().describe('Tab name, e.g. "Orders". Omit when only one tab fits.');
const VALUES = z
  .record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]))
  .describe(
    'Column header → value, e.g. { "Name": "Ana Silva", "Request": "Return", "Details": "Size too small" }.',
  );

const matchMode = (value) =>
  /^(contains|partial|like|includes|fuzzy)$/i.test(String(value || "").trim()) ? "contains" : "exact";

function shapeRow(columns, { row, cells }) {
  const values = {};
  for (const c of columns) {
    const v = cells[c.index];
    if (v !== undefined && v !== null && String(v).trim() !== "") values[c.name] = shapeValue(v);
  }
  const first = columns.length ? values[columns[0].name] : undefined;
  return { row, label: first === undefined ? `row ${row}` : first, values };
}

const cellMatches = (cell, value, mode) => {
  const have = norm(cell);
  const want = norm(value);
  return mode === "contains" ? Boolean(want) && have.includes(want) : have === want;
};

/** "2026-12-07 14:03" in the spreadsheet's time zone (UTC if it is not a valid zone). */
function nowIn(timeZone) {
  const fmt = (tz) =>
    new Intl.DateTimeFormat("en-CA", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(new Date());
  let parts;
  try {
    parts = fmt(timeZone);
  } catch {
    parts = fmt("UTC");
  }
  const p = Object.fromEntries(parts.map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
}

/**
 * Map `{ header: value }` from the agent onto columns. Refuses hidden and unknown
 * columns before anything is sent. Returns `[{ column, value, isOwner }]`.
 */
function mapValues(tab, columns, owner, input) {
  const { hidden } = settings();
  const entries = Object.entries(input || {});
  if (!entries.length) throw toolError("BAD_INPUT", "Give at least one column value.");
  const out = [];
  for (const [name, value] of entries) {
    if (owner && norm(name) === norm(owner.name)) {
      out.push({ column: owner, value, isOwner: true });
      continue;
    }
    if (hidden.has(norm(name))) {
      throw toolError("PRECONDITION", `The column "${name}" is not available to the assistant.`);
    }
    const { match } = matchByName(columns, name, (c) => c.name);
    if (!match) {
      throw toolError(
        "BAD_INPUT",
        `${tab.title} has no column "${name}". Columns: ${columns.map((c) => c.name).join(", ")}.`,
      );
    }
    if (out.some((o) => o.column.index === match.index)) {
      throw toolError("BAD_INPUT", `${match.name} is given twice.`);
    }
    out.push({ column: match, value, isOwner: owner ? match.index === owner.index : false });
  }
  return out;
}

const notFoundRow = (tab, row, scope) =>
  toolError(
    "NOT_FOUND",
    `No row ${row} in ${tab.title}${scope.email ? " for this customer" : ""}. Look it up with ` +
      "google_sheets_find_rows.",
  );

function noMatch(tab, column, value, mode, scope) {
  return toolError(
    "NOT_FOUND",
    `No row in ${tab.title} where ${column.name} ${mode === "contains" ? "contains" : "is"} ` +
      `"${String(value).trim()}"${scope.email ? " for this customer" : ""}. Check the value with ` +
      `the customer${mode === "exact" ? ', or search again with match: "contains"' : ""}.`,
  );
}

function registerRowTools(server) {
  server.tool(
    "google_sheets_find_rows",
    "Look up rows in an enabled Google Sheets tab (READ): an order by its number, a booking by " +
      "reference, stock by product name. Give the column to search and the value the customer " +
      "said; the column defaults to the tab's first column. Matching ignores case, accents and " +
      'punctuation; use match: "contains" for part of a value. Or pass `row` to reread a row. On ' +
      "tabs that hold customers' rows only the verified customer's own rows are returned, and " +
      "without a value you get all of them (\"my orders\"). Call google_sheets_list_sheets first if " +
      "you do not know the tab's columns.",
    {
      tab: TAB,
      column: z.string().optional().describe('Column to search, e.g. "Order number". Omit for the first column.'),
      value: z.string().optional().describe('What to look for, as the customer said it, e.g. "1042".'),
      match: z.string().optional().describe('"exact" (default) or "contains".'),
      row: z.number().int().min(2).optional().describe("A row number from an earlier result, instead of a search."),
      limit: z.number().int().min(1).max(20).optional().describe("Most rows to return (default 5)."),
    },
    handle(async (args, extra) => {
      const tab = await pickTab(args.tab, "read");
      const data = await loadTab(tab);
      const scope = readScope(tab, data.owner, extra);
      const mine = (r) => !scope.email || ownsRow(r.cells, scope.owner, scope.email);
      const limit = args.limit || 5;

      if (args.row) {
        const found = data.rows.find((r) => r.row === args.row);
        if (!found || !mine(found)) throw notFoundRow(tab, args.row, scope);
        const row = shapeRow(data.columns, found);
        return { tab: tab.title, rows: [row], summary: `Row ${row.row} (${row.label}) in ${tab.title}.` };
      }

      let column = null;
      let mode = "exact";
      let candidates;
      if (String(args.value || "").trim()) {
        column = pickColumn(tab, data.columns, args.column);
        mode = matchMode(args.match);
        candidates = data.rows.filter((r) => mine(r) && cellMatches(r.cells[column.index], args.value, mode));
        if (!candidates.length) throw noMatch(tab, column, args.value, mode, scope);
      } else if (scope.email) {
        candidates = data.rows.filter(mine);
        if (!candidates.length) {
          throw toolError("NOT_FOUND", `${tab.title} has no rows for this customer.`);
        }
      } else {
        throw toolError("BAD_INPUT", "Give the value to look for, or a row number.");
      }

      const rows = candidates.slice(0, limit).map((r) => shapeRow(data.columns, r));
      const more = candidates.length > limit;
      const what = column
        ? `where ${column.name} ${mode === "contains" ? "contains" : "is"} "${String(args.value).trim()}"`
        : "for this customer";
      return {
        tab: tab.title,
        searched: column ? { column: column.name, value: String(args.value).trim(), match: mode } : undefined,
        rows,
        more,
        summary:
          `Found ${candidates.length} row(s) in ${tab.title} ${what}: ${rows.map((r) => r.label).join(", ")}.` +
          (more ? ` Showing ${rows.length}; narrow the search or raise \`limit\`.` : "") +
          (data.truncated ? " Only the first rows of this long tab were searched." : ""),
      };
    }),
  );

  server.tool(
    "google_sheets_append_row",
    "Add a row to a Google Sheets tab the business allowed the assistant to add to (WRITE): log a " +
      "lead, a return request, a callback, a complaint. Pass values by column header " +
      "(google_sheets_list_sheets shows them); a Date column is filled in automatically. Confirm the " +
      "details with the customer first. On tabs that hold customers' rows the verified customer's " +
      "email is filled in for them; for an unverified customer the email they gave is marked as not " +
      "verified. Text is always saved as text, never as a formula. A customer conversation can only " +
      "add a few rows in a short time; past that, hand off instead of retrying.",
    { tab: TAB, values: VALUES },
    handle(async (args, extra) => {
      const tab = await pickTab(args.tab, "append");
      const { columns, owner } = (await headersOf([tab])).get(tab.title);
      if (!columns.length) {
        throw toolError("PRECONDITION", `${tab.title} has no header row, so the assistant cannot add rows to it.`);
      }
      const mapped = mapValues(tab, columns, owner, args.values);
      if (!mapped.some((m) => !m.isOwner && m.value !== null && String(m.value).trim() !== "")) {
        throw toolError("BAD_INPUT", "Give at least one value besides the email.");
      }

      const width = Math.max(...columns.map((c) => c.index), owner ? owner.index : 0) + 1;
      const cells = new Array(width).fill("");
      for (const m of mapped) if (!m.isOwner) cells[m.column.index] = safeCell(m.column.name, m.value);
      if (owner) {
        const given = mapped.find((m) => m.isOwner);
        cells[owner.index] = safeCell(owner.name, ownerValueForNewRow(owner, given && given.value, extra));
      }
      // Last check before writing: only calls that would really add a row use a slot.
      takeAppendSlot(extra);
      const dateColumn = columns.find((c) => DATE_HEADERS.has(norm(c.name)));
      if (dateColumn && !mapped.some((m) => m.column.index === dateColumn.index)) {
        cells[dateColumn.index] = nowIn((await spreadsheetMeta()).timeZone);
      }

      const range = `${quoteTab(tab.title)}!A:${columnLetter(width - 1)}`;
      const res = await sheetsApi("POST", `${spreadsheetPath()}/values/${encodeURIComponent(range)}:append`, {
        query: { valueInputOption: "USER_ENTERED", insertDataOption: "INSERT_ROWS" },
        body: { majorDimension: "ROWS", values: [cells] },
      });
      const row = rowOfRange(res && res.updates && res.updates.updatedRange);
      const saved = shapeRow(columns, { row, cells });
      return {
        status: "APPENDED",
        tab: tab.title,
        row: saved,
        summary: `Added a row to ${tab.title}${row ? ` (row ${row})` : ""}.`,
      };
    }),
  );

  server.tool(
    "google_sheets_update_row",
    "Change columns on one row of a Google Sheets tab (WRITE): update a phone number or add a note " +
      "on the customer's booking. Only the columns the business listed as changeable can be set " +
      "(google_sheets_list_sheets shows them), and only on the verified customer's own row. " +
      "Identify the row by `row` from google_sheets_find_rows, or by find_column + find_value " +
      "(must match exactly one row). Pass null to clear a cell. Returns the old and new values.",
    {
      tab: TAB,
      row: z.number().int().min(2).optional().describe("Row number from google_sheets_find_rows."),
      find_column: z.string().optional().describe('Column to find the row by, e.g. "Booking ref". Omit for the first column.'),
      find_value: z.string().optional().describe('Its value, e.g. "B-1042". Used when row is not given.'),
      values: VALUES,
    },
    handle(async (args, extra) => {
      const tab = await pickTab(args.tab, "update");
      const data = await loadTab(tab);
      const scope = updateScope(tab, data.owner, extra);
      const mapped = mapValues(tab, data.columns, data.owner, args.values);
      const changeable = data.columns.filter(
        (c) => tab.writable.has(norm(c.name)) && !(data.owner && c.index === data.owner.index),
      );
      for (const m of mapped) {
        if (m.isOwner || !changeable.some((c) => c.index === m.column.index)) {
          throw toolError(
            "PRECONDITION",
            `The assistant may not change ${m.column.name} in ${tab.title}. ` +
              (changeable.length
                ? `Columns it may change: ${changeable.map((c) => c.name).join(", ")}.`
                : "Hand the request to the team."),
          );
        }
      }

      const mine = (r) => !scope.email || ownsRow(r.cells, scope.owner, scope.email);
      let target;
      if (args.row) {
        target = data.rows.find((r) => r.row === args.row);
        if (!target || !mine(target)) throw notFoundRow(tab, args.row, scope);
      } else {
        if (!String(args.find_value || "").trim()) {
          throw toolError("BAD_INPUT", "Say which row to change: give row, or find_column and find_value.");
        }
        const column = pickColumn(tab, data.columns, args.find_column);
        const found = data.rows.filter((r) => mine(r) && cellMatches(r.cells[column.index], args.find_value, "exact"));
        if (!found.length) throw noMatch(tab, column, args.find_value, "exact", scope);
        if (found.length > 1) {
          throw toolError(
            "BAD_INPUT",
            `${found.length} rows in ${tab.title} have ${column.name} "${String(args.find_value).trim()}". ` +
              "Ask which one, then pass its row number.",
            { details: { matches: found.slice(0, 10).map((r) => shapeRow(data.columns, r)) } },
          );
        }
        target = found[0];
      }

      const before = {};
      for (const m of mapped) before[m.column.name] = shapeValue(target.cells[m.column.index] ?? "");

      const res = await sheetsApi("POST", `${spreadsheetPath()}/values:batchUpdate`, {
        body: {
          valueInputOption: "USER_ENTERED",
          includeValuesInResponse: true,
          data: mapped.map((m) => ({
            range: `${quoteTab(tab.title)}!${columnLetter(m.column.index)}${target.row}`,
            majorDimension: "ROWS",
            values: [[safeCell(m.column.name, m.value)]],
          })),
        },
      });
      const responses = (res && res.responses) || [];
      const after = {};
      mapped.forEach((m, i) => {
        const updated = responses[i] && responses[i].updatedData && responses[i].updatedData.values;
        after[m.column.name] = shapeValue(updated && updated[0] ? (updated[0][0] ?? "") : "");
      });
      const label = shapeRow(data.columns, target).label;
      return {
        status: "UPDATED",
        tab: tab.title,
        row: target.row,
        before,
        after,
        summary: `Updated ${mapped.map((m) => m.column.name).join(", ")} on row ${target.row} (${label}) in ${tab.title}.`,
      };
    }),
  );
}

module.exports = { registerRowTools };
