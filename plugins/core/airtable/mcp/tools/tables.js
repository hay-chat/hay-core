/**
 * airtable_list_tables: which tables the assistant may use, with their fields,
 * so it knows what to search and what it may write. For staff (the dashboard
 * playground) it also lists the other tables the token can see, so the business
 * can pick which ones to enable in the plugin settings.
 *
 * Calls: GET /v0/meta/bases, GET /v0/meta/bases/{baseId}/tables (see lib/tables.js).
 */

const { z } = require("zod");
const { callerIdentity } = require("@hay/plugin-sdk/identity");
const { handle, norm, matchByName, tableLabel } = require("../lib/format");
const {
  allowedTables,
  hiddenFields,
  customerFields,
  unownedWritableTables,
  ownerFieldOf,
  baseTables,
  READ_ONLY_TYPES,
  MAX_BASES_SCANNED,
} = require("../lib/tables");

const MAX_OTHER_TABLES = 50;

function shapeTable(table, hidden, forCustomers) {
  const owner = ownerFieldOf(table);
  const customerMayChange = table.writable
    ? table.fields
        .filter((f) => forCustomers.has(norm(f.name)) && !hidden.has(norm(f.name)))
        .map((f) => f.name)
    : [];
  return {
    table: table.name,
    base: table.baseName,
    description: table.description || undefined,
    canChange: table.writable,
    customerRows: owner ? `rows belong to the customer whose email is in ${owner.name}` : undefined,
    customerMayChange: table.writable ? customerMayChange : undefined,
    mainField: (table.fields.find((f) => f.id === table.primaryFieldId) || {}).name,
    fields: table.fields
      .filter((f) => !hidden.has(norm(f.name)))
      .map((f) => ({
        name: f.name,
        type: f.type,
        writable: table.writable && !READ_ONLY_TYPES.has(f.type) ? true : undefined,
        options: f.options && f.options.choices ? f.options.choices.map((c) => c.name) : undefined,
        description: f.description || undefined,
      })),
  };
}

function registerTableTools(server) {
  server.tool(
    "airtable_list_tables",
    "List the Airtable tables the assistant may use (READ), with each table's fields, field " +
      "types, select options and whether the assistant may add or change rows. Call it before " +
      "searching a table whose fields you do not know. Pass `table` to see just one.",
    {
      table: z.string().optional().describe('Only this table, e.g. "Orders".'),
    },
    handle(async (args, extra) => {
      const { tables, problems, bases } = await allowedTables();
      const hidden = hiddenFields();
      let shown = tables;
      if (String(args.table || "").trim()) {
        const { match, candidates } = matchByName(tables, args.table, (t) => t.name);
        shown = match ? [match] : candidates;
      }
      const result = {
        tables: shown.map((t) => shapeTable(t, hidden, customerFields())),
        summary: tables.length
          ? `Enabled tables: ${tables
              .map((t) => `${tableLabel(t)}${t.writable ? " (can change)" : " (read only)"}`)
              .join(", ")}.`
          : "No Airtable table is enabled for the assistant yet.",
      };

      if (callerIdentity(extra).trust === "staff") {
        if (problems.length) result.settingsProblems = problems;
        const unowned = unownedWritableTables(tables);
        if (unowned.length) {
          result.settingsWarnings = [
            `${unowned.map(tableLabel).join(", ")} can be changed by the assistant but ` +
              "has no customer email field, so its rows belong to nobody: any visitor can add " +
              "rows, and customers may change the allowed fields on any row. Set the customer " +
              "email field in the plugin settings and add that field to the table, or keep the " +
              "table read-only.",
          ];
        }
        const enabled = new Set(tables.map((t) => t.id));
        const others = [];
        for (const base of bases.slice(0, MAX_BASES_SCANNED)) {
          if (others.length >= MAX_OTHER_TABLES) break;
          for (const t of await baseTables(base.id)) {
            if (!enabled.has(t.id)) others.push(`${base.name} / ${t.name}`);
          }
        }
        result.notEnabled = others.slice(0, MAX_OTHER_TABLES);
        result.howToEnable =
          'Add tables in the Airtable plugin settings, one per line, as "Base name / Table name" ' +
          "or by pasting the table's Airtable URL.";
      }
      return result;
    }),
  );
}

module.exports = { registerTableTools };
