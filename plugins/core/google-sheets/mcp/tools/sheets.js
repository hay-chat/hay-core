/**
 * google_sheets_list_sheets: the tabs the assistant may use, with their columns,
 * what it may add or change and which tabs hold customers' rows. For staff (the
 * dashboard playground) also the spreadsheet's link, the tabs not enabled yet
 * and any settings problems.
 *
 * Calls: spreadsheets.get, values.batchGet (header rows); see lib/sheet.js.
 */

const { z } = require("zod");
const { callerIdentity } = require("@hay/plugin-sdk/identity");
const { handle, norm, matchByName } = require("../lib/format");
const { enabledTabs, headersOf } = require("../lib/sheet");

function shapeTab(tab, { columns, owner }) {
  const changeable = columns
    .filter((c) => tab.writable.has(norm(c.name)) && !(owner && c.index === owner.index))
    .map((c) => c.name);
  return {
    tab: tab.title,
    columns: columns.map((c) => c.name),
    canAddRows: tab.canAppend,
    changeableColumns: changeable.length ? changeable : undefined,
    customerRows: owner
      ? `rows belong to the customer whose email is in ${owner.name}; only the verified customer's own rows are shown`
      : undefined,
  };
}

function registerSheetTools(server) {
  server.tool(
    "google_sheets_list_sheets",
    "List the Google Sheets tabs the assistant may use (READ), with each tab's columns, whether " +
      "it may add rows, which columns it may change, and which tabs hold customers' own rows. " +
      "Call it before searching a tab whose columns you do not know. Pass `tab` to see just one.",
    {
      tab: z.string().optional().describe('Only this tab, e.g. "Orders".'),
    },
    handle(async (args, extra) => {
      const { tabs, problems, meta } = await enabledTabs();
      let shown = tabs;
      if (String(args.tab || "").trim()) {
        const { match, candidates } = matchByName(tabs, args.tab, (t) => t.title);
        shown = match ? [match] : candidates;
      }
      const headers = await headersOf(shown);
      const result = {
        tabs: shown.map((t) => shapeTab(t, headers.get(t.title))),
        summary: tabs.length
          ? `Enabled tabs: ${tabs
              .map((t) => {
                const can = [t.canAppend && "add rows", t.writable.size && "change rows"].filter(Boolean);
                return `${t.title} (${can.length ? can.join(", ") : "read only"})`;
              })
              .join(", ")}.`
          : "No tab of the spreadsheet is enabled for the assistant yet.",
      };

      if (callerIdentity(extra).trust === "staff") {
        result.spreadsheet = { title: meta.title, url: meta.url };
        if (problems.length) result.settingsProblems = problems;
        const enabled = new Set(tabs.map((t) => t.title));
        result.notEnabled = meta.tabs.map((t) => t.title).filter((title) => !enabled.has(title));
        result.howToEnable =
          "List tabs in the Google Sheets plugin settings, one per line. To use a tab from another " +
          "spreadsheet, right-click it there → Copy to → Existing spreadsheet → this spreadsheet.";
      }
      return result;
    }),
  );
}

module.exports = { registerSheetTools };
