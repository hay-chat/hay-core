/**
 * Build `filterByFormula` expressions without letting customer text become formula code.
 *
 * Docs: https://airtable.com/developers/web/api/list-records (filterByFormula
 * "can reference field names or IDs"); LOWER, TRIM, FIND and AND are standard
 * Airtable formula functions.
 *
 * The injection risk: a value like `x" , TRUE(), "` pasted into a formula would
 * close the string and match every row. Two rules keep customer text inert:
 *   1. Values only ever appear inside one double-quoted string literal, with
 *      backslashes and double quotes backslash-escaped and control characters
 *      (newlines, tabs) folded into spaces.
 *   2. Fields are referenced by their schema id (`{fldXXXX}`), never by a name
 *      the model typed, and the id must be plain alphanumeric.
 */

const { toolError } = require("@hay/plugin-sdk/tool-errors");

const MAX_VALUE = 500;
const FIELD_ID = /^fld[A-Za-z0-9]+$/;

/** A formula string literal holding `value` verbatim. */
function formulaString(value) {
  const text = String(value ?? "")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .trim();
  return `"${text.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/** `{fldXXXX}` for a schema field. */
function fieldRef(field) {
  if (!field || !FIELD_ID.test(String(field.id))) {
    throw toolError("INTERNAL", `Airtable returned an unexpected field id for "${field && field.name}".`);
  }
  return `{${field.id}}`;
}

function checkValue(value) {
  const text = String(value ?? "").trim();
  if (!text) throw toolError("BAD_INPUT", "Give the value to look for (e.g. the order number).");
  if (text.length > MAX_VALUE) {
    throw toolError("BAD_INPUT", `The value is too long to search for (max ${MAX_VALUE} characters).`);
  }
  return text;
}

/**
 * Rows whose field equals (`exact`, case-insensitive, trimmed) or contains the value.
 * `& ""` turns numbers, dates and lists into text so any field type compares.
 */
function matchFormula(field, value, mode = "exact") {
  const ref = fieldRef(field);
  const lit = formulaString(checkValue(value));
  if (mode === "contains") return `FIND(LOWER(${lit}), LOWER(${ref} & "")) > 0`;
  return `LOWER(TRIM(${ref} & "")) = LOWER(${lit})`;
}

/** Rows whose owner field mentions this email (narrowing only; ownership is re-checked in code). */
function ownerFormula(field, email) {
  return `FIND(LOWER(${formulaString(email)}), LOWER(${fieldRef(field)} & "")) > 0`;
}

const and = (...parts) => {
  const kept = parts.filter(Boolean);
  return kept.length > 1 ? `AND(${kept.join(", ")})` : kept[0] || "";
};

module.exports = { formulaString, fieldRef, matchFormula, ownerFormula, and };
