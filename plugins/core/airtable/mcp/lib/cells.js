/**
 * Turn what the agent passes ("3", "yes", "pending") into the cell value each
 * Airtable field type expects, so writes go out with `typecast: false` and never
 * invent new select options or linked rows.
 *
 * Cell formats: https://airtable.com/developers/web/api/field-model
 */

const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { norm, matchByName } = require("./format");
const { READ_ONLY_TYPES, hiddenFields } = require("./tables");

const TEXT_TYPES = new Set([
  "singleLineText",
  "multilineText",
  "richText",
  "email",
  "url",
  "phoneNumber",
]);
const NUMBER_TYPES = new Set(["number", "currency", "percent", "rating", "duration"]);
const TRUE_WORDS = new Set(["true", "yes", "y", "1", "x", "sim", "s", "checked", "on"]);
const FALSE_WORDS = new Set(["false", "no", "n", "0", "nao", "unchecked", "off", ""]);

const bad = (field, message) => toolError("BAD_INPUT", `${field.name}: ${message}`);
const asList = (value) =>
  Array.isArray(value)
    ? value
    : String(value)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);

function toNumber(field, value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  let s = String(value).replace(/[^\d.,-]/g, "");
  s = s.includes(",") && !s.includes(".") ? s.replace(",", ".") : s.replace(/,/g, "");
  const n = Number(s);
  if (!s || !Number.isFinite(n)) throw bad(field, `"${value}" is not a number.`);
  return n;
}

function toChoice(field, value) {
  const choices = (field.options && field.options.choices) || [];
  const match = choices.find((c) => norm(c.name) === norm(value));
  if (match) return match.name;
  throw bad(field, `"${value}" is not an option. Options: ${choices.map((c) => c.name).join(", ")}.`);
}

function toDate(field, value, withTime) {
  const s = String(value).trim();
  const d = new Date(s);
  if (!s || Number.isNaN(d.getTime())) {
    throw bad(field, `"${value}" is not a date. Use YYYY-MM-DD${withTime ? " or an ISO date-time" : ""}.`);
  }
  if (withTime) return d.toISOString();
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : d.toISOString().slice(0, 10);
}

/** The cell value for one field, or null to clear it. */
function cellValue(field, value) {
  if (value === null || value === undefined || value === "") return null;
  const t = field.type;
  if (TEXT_TYPES.has(t)) return typeof value === "string" ? value : String(value);
  if (NUMBER_TYPES.has(t)) return toNumber(field, value);
  if (t === "checkbox") {
    if (typeof value === "boolean") return value;
    const w = norm(value);
    if (TRUE_WORDS.has(w)) return true;
    if (FALSE_WORDS.has(w)) return false;
    throw bad(field, `"${value}" is not yes or no.`);
  }
  if (t === "singleSelect") return toChoice(field, value);
  if (t === "multipleSelects") return asList(value).map((v) => toChoice(field, v));
  if (t === "date") return toDate(field, value, false);
  if (t === "dateTime") return toDate(field, value, true);
  if (t === "barcode") return { text: String(value) };
  if (t === "multipleRecordLinks") {
    const ids = asList(value).map((v) => String(v).trim());
    if (ids.some((id) => !/^rec[A-Za-z0-9]+$/.test(id))) {
      throw bad(field, "links take record ids (recXXXX). Find them with airtable_find_records first.");
    }
    return ids;
  }
  throw bad(field, `the assistant cannot write ${t} fields. Ask the team to fill it in.`);
}

/**
 * Map `{ "field name": value }` from the agent onto the table's fields and cell
 * formats. Refuses unknown, hidden and computed fields before anything is sent.
 * Returns `{ fields: { [fieldName]: cell }, names: string[] }`.
 */
function buildCells(table, input, { allowClear }) {
  const hidden = hiddenFields();
  const entries = Object.entries(input || {});
  if (!entries.length) throw toolError("BAD_INPUT", "Give at least one field to set.");
  const fields = {};
  for (const [name, value] of entries) {
    if (hidden.has(norm(name))) {
      throw toolError("PRECONDITION", `The field "${name}" is not available to the assistant.`);
    }
    const visible = table.fields.filter((f) => !hidden.has(norm(f.name)));
    const { match } = matchByName(visible, name, (f) => f.name);
    if (!match) {
      throw toolError(
        "BAD_INPUT",
        `${table.name} has no field "${name}". Fields: ${visible
          .filter((f) => !READ_ONLY_TYPES.has(f.type))
          .map((f) => f.name)
          .join(", ")}.`,
      );
    }
    if (READ_ONLY_TYPES.has(match.type)) {
      throw toolError("BAD_INPUT", `${match.name} is calculated by Airtable and cannot be set.`);
    }
    const cell = cellValue(match, value);
    if (cell === null && !allowClear) continue;
    fields[match.name] = cell;
  }
  if (!Object.keys(fields).length) throw toolError("BAD_INPUT", "Give at least one field value to set.");
  return { fields, names: Object.keys(fields) };
}

module.exports = { cellValue, buildCells };
