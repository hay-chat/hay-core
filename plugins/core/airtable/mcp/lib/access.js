/**
 * Whose rows may this caller see or change?
 *
 * Airtable rows often hold customers' data (orders, bookings). When the business
 * names an owner email field (AIRTABLE_OWNER_EMAIL_FIELD) and a table has it,
 * rows in that table belong to the customer whose email is in it:
 *   - staff (dashboard playground, simulations): every row;
 *   - a customer core verified for this conversation, with an email: only rows
 *     whose owner field holds that email;
 *   - anyone else: no rows (the agent is told to hand off or ask them to sign in).
 * Tables without that field are shared reference data (catalog, opening hours):
 * any caller may read them. Core sends the verified customer with every tool
 * call as `_meta["chat.hay/customer"]` (see @hay/plugin-sdk/identity).
 */

const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { callerIdentity } = require("@hay/plugin-sdk/identity");
const { ownerFieldOf } = require("./tables");
const { norm } = require("./format");

/**
 * `{ field: null }` (no ownership on this table), `{ field, email: null }` (staff:
 * every row) or `{ field, email }` (only that customer's rows). Throws for an
 * unverified caller on an owned table.
 */
function ownerScope(table, extra) {
  const field = ownerFieldOf(table);
  if (!field) return { field: null, email: null };
  const who = callerIdentity(extra);
  if (who.trust === "staff") return { field, email: null };
  if (who.trust === "verified" && who.email) return { field, email: who.email };
  throw toolError(
    "PRECONDITION",
    `Rows in ${table.name} belong to customers, and the customer in this conversation is not ` +
      "verified by email, so they cannot be looked up or changed. Ask the customer to sign in, or " +
      "hand the conversation to the team.",
  );
}

/**
 * For a new row: the owner field, the verified customer's email to fill in, and
 * whether the caller may name an owner at all. Staff name anyone; a verified
 * customer only themselves (filled in); anyone else may not set the owner field,
 * or they could file rows in another customer's name.
 */
function ownerForNewRow(table, extra) {
  const field = ownerFieldOf(table);
  const who = callerIdentity(extra);
  const staff = who.trust === "staff";
  const email = field && who.trust === "verified" && who.email ? who.email : null;
  return { field, email, mayNameOwner: staff };
}

/**
 * Throws unless this caller may change these fields of an existing row. Staff
 * change any writable field; a customer only the fields the business listed in
 * "Fields customers may change" (none listed: no changes at all).
 */
function assertMayChangeFields(table, names, extra, allowed) {
  if (callerIdentity(extra).trust === "staff") return;
  if (!allowed.size) {
    throw toolError(
      "PRECONDITION",
      `Customers cannot change rows in ${table.name}: the business has not listed any field ` +
        "customers may change. Hand the request to the team.",
    );
  }
  const refused = names.filter((n) => !allowed.has(norm(n)));
  if (refused.length) {
    const ok = table.fields.filter((f) => allowed.has(norm(f.name))).map((f) => f.name);
    throw toolError(
      "PRECONDITION",
      `A customer cannot change ${refused.join(", ")} in ${table.name}. ` +
        (ok.length ? `Fields they may change: ${ok.join(", ")}. ` : "") +
        "Hand the rest of the request to the team.",
      { details: { refused } },
    );
  }
}

const flatten = (value) =>
  Array.isArray(value) ? value.flatMap(flatten) : value === null || value === undefined ? [] : [value];

/** True when the row's owner field holds `email` (case-insensitive, exact). */
function ownsRow(record, field, email) {
  const want = String(email).trim().toLowerCase();
  return flatten((record.fields || {})[field.name]).some(
    (v) => String(v).trim().toLowerCase() === want,
  );
}

module.exports = { ownerScope, ownerForNewRow, ownsRow, assertMayChangeFields };
