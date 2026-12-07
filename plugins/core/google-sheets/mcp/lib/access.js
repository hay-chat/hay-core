/**
 * Whose rows may this caller see, add or change?
 *
 * A tab with the customer email column (GOOGLE_SHEETS_OWNER_COLUMN) holds
 * customers' rows: each row belongs to the customer whose email is in it.
 *   - staff (dashboard playground, simulations): every row;
 *   - a customer core verified for this conversation, with an email: only rows
 *     whose email column holds that email;
 *   - anyone else: no rows (the agent is told to ask them to sign in or hand off).
 * Tabs without that column are shared reference data (price list, stock, hours):
 * any caller may read them, but only staff may change their rows, since no
 * customer is the row's owner.
 *
 * Core sends the verified customer with every tool call as
 * `_meta["chat.hay/customer"]` (see @hay/plugin-sdk/identity). A typed email is
 * never proof of identity.
 */

const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { callerIdentity } = require("@hay/plugin-sdk/identity");
const { sameEmail } = require("./format");

/** Written into the email column of a row an unverified caller adds. */
const NOT_VERIFIED_MARK = "(identity not verified)";

const notVerified = (tab) =>
  toolError(
    "PRECONDITION",
    `Rows in ${tab.title} belong to customers, and the customer in this conversation is not ` +
      "verified by email, so they cannot be looked up or changed. Ask the customer to sign in, or " +
      "hand the conversation to the team.",
  );

/**
 * Read scope: `{ owner: null }` (shared tab), `{ owner, email: null }` (staff:
 * every row) or `{ owner, email }` (only that customer's rows). Throws for an
 * unverified caller on a customers' tab.
 */
function readScope(tab, owner, extra) {
  if (!owner) return { owner: null, email: null };
  const who = callerIdentity(extra);
  if (who.trust === "staff") return { owner, email: null };
  if (who.trust === "verified" && who.email) return { owner, email: who.email };
  throw notVerified(tab);
}

/**
 * Update scope: staff may change any row; a verified customer only their own rows
 * on a customers' tab; nobody else may change anything.
 */
function updateScope(tab, owner, extra) {
  const who = callerIdentity(extra);
  if (who.trust === "staff") return { owner, email: null };
  if (!owner) {
    throw toolError(
      "PRECONDITION",
      `Rows in ${tab.title} do not belong to a customer, so the assistant may not change them in a ` +
        "conversation. Hand the request to the team.",
    );
  }
  if (who.trust === "verified" && who.email) return { owner, email: who.email };
  throw notVerified(tab);
}

/**
 * The email column's value on a new row.
 *   staff: what was given; verified customer: their verified email (a different
 *   one is refused); anyone else: what they typed, marked as not verified, so the
 *   row is never matched as a verified customer's own row.
 */
function ownerValueForNewRow(owner, given, extra) {
  const who = callerIdentity(extra);
  const typed = given === undefined || given === null ? "" : String(given).trim();
  if (who.trust === "staff") return typed;
  if (who.trust === "verified" && who.email) {
    if (typed && !sameEmail(typed, who.email)) {
      throw toolError(
        "PRECONDITION",
        `${owner.name} must be the verified customer's own email (${who.email}). Leave it out and ` +
          "it is filled in.",
      );
    }
    return who.email;
  }
  return typed ? `${typed} ${NOT_VERIFIED_MARK}` : NOT_VERIFIED_MARK;
}

/** True when the row's email column holds `email`. */
const ownsRow = (cells, owner, email) => sameEmail(cells[owner.index], email);

module.exports = { readScope, updateScope, ownerValueForNewRow, ownsRow, NOT_VERIFIED_MARK };
