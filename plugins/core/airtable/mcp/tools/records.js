/**
 * Record tools: the playbook steps "look up my order/booking", "add a row",
 * "change a field on a row".
 *
 *   airtable_find_records   GET /v0/{baseId}/{tableId}?filterByFormula=… or GET …/{recordId}
 *   airtable_create_record  POST /v0/{baseId}/{tableId}           (writable tables only)
 *   airtable_update_record  find the row, then PATCH …/{recordId}  (writable tables only)
 *
 * Docs: https://airtable.com/developers/web/api/list-records,
 * https://airtable.com/developers/web/api/get-record,
 * https://airtable.com/developers/web/api/create-records,
 * https://airtable.com/developers/web/api/update-record (PATCH keeps unspecified fields).
 */

const { z } = require("zod");
const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { airtableApi } = require("../lib/client");
const { handle, norm, shapeRecord, shapeValue, tableLabel } = require("../lib/format");
const { matchFormula, ownerFormula, and } = require("../lib/formula");
const { pickTable, pickField, hiddenFields, customerFields } = require("../lib/tables");
const { ownerScope, ownerForNewRow, ownsRow, assertMayChangeFields } = require("../lib/access");
const { buildCells } = require("../lib/cells");

const RECORD_ID = /^rec[A-Za-z0-9]+$/;
const recordsPath = (table) =>
  `/v0/${encodeURIComponent(table.baseId)}/${encodeURIComponent(table.id)}`;

const TABLE = z
  .string()
  .optional()
  .describe('Table name, e.g. "Orders". Omit when only one table is enabled.');
const FIELDS = z
  .record(z.string(), z.unknown())
  .describe(
    'Field name → value, e.g. { "Status": "Cancelled", "Notes": "Customer asked by chat" }. ' +
      "Select fields take one of their options; dates YYYY-MM-DD; linked rows take record ids.",
  );

const matchMode = (value) =>
  /^(contains|partial|like|includes|fuzzy)$/i.test(String(value || "").trim()) ? "contains" : "exact";

/** The record, or NOT_FOUND. Refuses a row the verified customer does not own. */
async function getOwnedRecord(table, recordId, scope) {
  const id = String(recordId || "").trim();
  if (!RECORD_ID.test(id)) {
    throw toolError("BAD_INPUT", `"${recordId}" is not an Airtable record id (they start with "rec").`);
  }
  let record;
  try {
    record = await airtableApi("GET", `${recordsPath(table)}/${id}`, { throttleKey: table.baseId });
  } catch (err) {
    if (err && err.code === "NOT_FOUND") {
      throw toolError("NOT_FOUND", `No row ${id} in ${tableLabel(table)}. Look it up with airtable_find_records.`);
    }
    throw err;
  }
  if (scope.email && !ownsRow(record, scope.field, scope.email)) {
    throw toolError(
      "PRECONDITION",
      `That row of ${table.name} does not belong to the verified customer, so it cannot be shown or changed.`,
    );
  }
  return record;
}

/** Rows where `field` matches `value`, limited to the caller's own rows on owned tables. */
async function searchRecords(table, field, value, mode, scope, limit) {
  const formula = and(
    matchFormula(field, value, mode),
    scope.email ? ownerFormula(scope.field, scope.email) : "",
  );
  const res = await airtableApi("GET", recordsPath(table), {
    query: { filterByFormula: formula, maxRecords: limit + 1, pageSize: limit + 1 },
    throttleKey: table.baseId,
  });
  const records = ((res && res.records) || []).filter(
    (r) => !scope.email || ownsRow(r, scope.field, scope.email),
  );
  return { records: records.slice(0, limit), more: records.length > limit };
}

function notFound(table, field, value, mode, scope) {
  return toolError(
    "NOT_FOUND",
    `No row in ${tableLabel(table)} where ${field.name} ${mode === "contains" ? "contains" : "is"} ` +
      `"${String(value).trim()}"${scope.email ? " for this customer" : ""}. Check the value with the ` +
      `customer${mode === "exact" ? ', or search again with match: "contains"' : ""}.`,
  );
}

function registerRecordTools(server) {
  server.tool(
    "airtable_find_records",
    "Look up rows in an enabled Airtable table (READ): an order by its number, a booking by " +
      "reference, a customer by email, a product by name. Give the field to search and the value " +
      "the customer said; the field defaults to the table's main (first) field. Matching ignores " +
      "case and spaces; use match: \"contains\" for part of a value. Or pass record_id to reread a " +
      "row. Returns up to `limit` rows with all their visible fields. On tables that hold " +
      "customers' rows, only the verified customer's own rows are returned. Call " +
      "airtable_list_tables first if you do not know the table's fields.",
    {
      table: TABLE,
      field: z
        .string()
        .optional()
        .describe('Field to search, e.g. "Order number" or "Email". Omit for the main field.'),
      value: z.string().optional().describe('What to look for, as the customer said it, e.g. "1042".'),
      match: z
        .string()
        .optional()
        .describe('"exact" (default) or "contains" (the field contains the value).'),
      record_id: z.string().optional().describe("A row id (recXXXX) from an earlier result, instead of a search."),
      limit: z.number().int().min(1).max(20).optional().describe("Most rows to return (default 5)."),
    },
    handle(async (args, extra) => {
      const table = await pickTable(args.table);
      const scope = ownerScope(table, extra);
      const hidden = hiddenFields();

      if (args.record_id) {
        const record = await getOwnedRecord(table, args.record_id, scope);
        const row = shapeRecord(table, record, hidden);
        return {
          table: tableLabel(table),
          records: [row],
          summary: `Row ${row.label} in ${tableLabel(table)}.`,
        };
      }

      if (!String(args.value || "").trim()) {
        throw toolError("BAD_INPUT", "Give the value to look for, or a record_id.");
      }
      const field = pickField(table, args.field);
      const mode = matchMode(args.match);
      const limit = args.limit || 5;
      const { records, more } = await searchRecords(table, field, args.value, mode, scope, limit);
      if (!records.length) throw notFound(table, field, args.value, mode, scope);

      const rows = records.map((r) => shapeRecord(table, r, hidden));
      return {
        table: tableLabel(table),
        searched: { field: field.name, value: String(args.value).trim(), match: mode },
        records: rows,
        more,
        summary:
          `Found ${rows.length}${more ? "+" : ""} row(s) in ${tableLabel(table)} where ${field.name} ` +
          `${mode === "contains" ? "contains" : "is"} "${String(args.value).trim()}": ` +
          `${rows.map((r) => r.label).join(", ")}.` +
          (more ? " There are more; narrow the search or raise `limit`." : ""),
      };
    }),
  );

  server.tool(
    "airtable_create_record",
    "Add a row to an Airtable table the business allowed the assistant to change (WRITE): a " +
      "booking request, a lead, a return request, a callback. Pass the field values by field " +
      "name; computed fields cannot be set and select fields must use one of their options " +
      "(airtable_list_tables shows them). Confirm the details with the customer first. On tables " +
      "that hold customers' rows, the verified customer's email is filled in for them; a customer " +
      "who is not verified cannot fill in that email field.",
    { table: TABLE, fields: FIELDS },
    handle(async (args, extra) => {
      const table = await pickTable(args.table, { forWrite: true });
      const { fields } = buildCells(table, args.fields, { allowClear: false });

      const scope = ownerForNewRow(table, extra);
      if (scope.field && scope.email) {
        const given = fields[scope.field.name];
        if (given === undefined) fields[scope.field.name] = scope.email;
        else if (norm(given) !== norm(scope.email)) {
          throw toolError(
            "PRECONDITION",
            `${scope.field.name} must be the verified customer's own email (${scope.email}).`,
          );
        }
      } else if (scope.field && !scope.mayNameOwner && fields[scope.field.name] !== undefined) {
        // An email typed in the chat is a claim: the row would then show up as
        // that customer's own.
        throw toolError(
          "PRECONDITION",
          `${scope.field.name} can only be filled in for a customer verified by email. Leave it ` +
            "out, or ask the customer to sign in.",
        );
      }

      const record = await airtableApi("POST", recordsPath(table), {
        body: { fields, typecast: false },
        throttleKey: table.baseId,
      });
      const row = shapeRecord(table, record, hiddenFields());
      return {
        status: "CREATED",
        table: tableLabel(table),
        record: row,
        summary: `Added ${row.label} to ${tableLabel(table)}.`,
      };
    }),
  );

  server.tool(
    "airtable_update_record",
    "Change fields on one row of an Airtable table the business allowed the assistant to change " +
      "(WRITE): set an order's status, move a booking date, update a phone number. Identify the " +
      "row by record_id, or by find_field + find_value (must match exactly one row). Only the " +
      "fields you pass change; pass null to clear one. A customer may only change the fields the " +
      "business allowed for customers (airtable_list_tables shows them as customerMayChange), " +
      "and on tables that hold customers' rows only their own row. Returns the old and new values.",
    {
      table: TABLE,
      record_id: z.string().optional().describe("Row id (recXXXX) from airtable_find_records."),
      find_field: z.string().optional().describe('Field to find the row by, e.g. "Order number". Omit for the main field.'),
      find_value: z.string().optional().describe('Its value, e.g. "1042". Used when record_id is not given.'),
      fields: FIELDS,
    },
    handle(async (args, extra) => {
      const table = await pickTable(args.table, { forWrite: true });
      const scope = ownerScope(table, extra);
      const { fields, names } = buildCells(table, args.fields, { allowClear: true });
      assertMayChangeFields(table, names, extra, customerFields());

      if (scope.email && scope.field.name in fields && norm(fields[scope.field.name]) !== norm(scope.email)) {
        throw toolError("PRECONDITION", `${scope.field.name} cannot be changed to another email.`);
      }

      let record;
      if (args.record_id) {
        record = await getOwnedRecord(table, args.record_id, scope);
      } else {
        if (!String(args.find_value || "").trim()) {
          throw toolError("BAD_INPUT", "Say which row to change: give record_id, or find_field and find_value.");
        }
        const field = pickField(table, args.find_field);
        const { records } = await searchRecords(table, field, args.find_value, "exact", scope, 5);
        if (!records.length) throw notFound(table, field, args.find_value, "exact", scope);
        if (records.length > 1) {
          throw toolError(
            "BAD_INPUT",
            `${records.length} rows in ${table.name} have ${field.name} "${args.find_value}". Ask ` +
              "which one, then pass its record_id.",
            { details: { matches: records.map((r) => shapeRecord(table, r, hiddenFields())) } },
          );
        }
        record = records[0];
      }

      const before = {};
      for (const name of names) before[name] = shapeValue((record.fields || {})[name] ?? null);

      const updated = await airtableApi("PATCH", `${recordsPath(table)}/${record.id}`, {
        body: { fields, typecast: false },
        throttleKey: table.baseId,
      });
      const row = shapeRecord(table, updated, hiddenFields());
      const after = {};
      for (const name of names) after[name] = shapeValue((updated.fields || {})[name] ?? null);
      return {
        status: "UPDATED",
        table: tableLabel(table),
        record: row,
        before,
        after,
        summary: `Updated ${names.join(", ")} on ${row.label} in ${tableLabel(table)}.`,
      };
    }),
  );
}

module.exports = { registerRecordTools };
