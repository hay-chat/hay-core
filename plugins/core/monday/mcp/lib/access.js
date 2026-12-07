/**
 * Whose items may this caller see or change?
 *
 * monday.com boards often hold customers' requests (support tickets, orders,
 * leads). When the business names a customer email column
 * (MONDAY_CUSTOMER_EMAIL_COLUMN) and a board has it, items on that board belong
 * to the customer whose email is in it:
 *   - staff (dashboard playground, simulations): every item;
 *   - a customer core verified for this conversation, with an email: only items
 *     whose email column holds that email;
 *   - anyone else: no items (the agent is told to hand off or ask them to sign in).
 * Boards without that column are shared reference data (a roadmap, a status
 * board): any caller may read them. Core sends the verified customer with every
 * tool call as `_meta["chat.hay/customer"]` (see @hay/plugin-sdk/identity).
 *
 * Writes:
 *   - changing an item's status is staff only (the state of a request or lead
 *     is the team's call);
 *   - an update on an item of a board without the email column comes from no
 *     customer of record, so for anyone but staff it is labelled as unverified
 *     chat input;
 *   - a new item's email column is filled only with the verified customer's
 *     email (or what staff give): an email typed by anyone else is not proof,
 *     so it is passed on in a labelled update instead, and an item from an
 *     unverified caller is named "[Unverified] …".
 */

const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { callerIdentity } = require("@hay/plugin-sdk/identity");
const { ownerColumnOf } = require("./boards");

/**
 * `{ column: null }` (no ownership on this board), `{ column, email: null }`
 * (staff: every item) or `{ column, email }` (only that customer's items).
 * Throws for an unverified caller on an owned board.
 */
function ownerScope(board, extra) {
  const column = ownerColumnOf(board);
  if (!column) return { column: null, email: null };
  const who = callerIdentity(extra);
  if (who.trust === "staff") return { column, email: null };
  if (who.trust === "verified" && who.email) return { column, email: who.email };
  throw toolError(
    "PRECONDITION",
    `Items on ${board.name} belong to customers, and the customer in this conversation is not ` +
      "verified by email, so they cannot be looked up or changed. Ask the customer to sign in, or " +
      "hand the conversation to the team.",
  );
}

/**
 * For a new item: the email column, the verified customer's email to fill in
 * (null otherwise), and whether the caller may fill it themselves (staff only).
 */
function ownerForNewItem(board, extra) {
  const column = ownerColumnOf(board);
  const who = callerIdentity(extra);
  const email = column && who.trust === "verified" && who.email ? who.email : null;
  return { column, email, staff: who.trust === "staff" };
}

const UNVERIFIED_LABEL =
  "[Unverified chat input: written in a chat whose sender was not verified as this item's " +
  "customer. Check before acting on it.]";

/** Text from a caller who is not staff or the item's verified customer, labelled for the team. */
const labelUnverified = (text) => `${UNVERIFIED_LABEL}\n\n${text}`;

/** Prefix of an item an unverified caller created. */
const UNVERIFIED_ITEM = "[Unverified] ";

const same = (a, b) => String(a).trim().toLowerCase() === String(b).trim().toLowerCase();

/** Every email-ish string in a column value: its text and, for email columns, the stored address. */
function columnEmails(cv) {
  const out = [];
  if (cv.text) out.push(...String(cv.text).split(/[,;\s]+/));
  if (cv.value) {
    try {
      const parsed = JSON.parse(cv.value);
      if (parsed && typeof parsed === "object") {
        if (parsed.email) out.push(parsed.email);
        if (parsed.text) out.push(parsed.text);
      } else if (typeof parsed === "string") out.push(parsed);
    } catch {
      // value is not JSON: nothing more to read
    }
  }
  return out.filter(Boolean);
}

/** True when the item's email column holds `email` (case-insensitive, exact). */
function ownsItem(item, column, email) {
  const cv = (item.column_values || []).find((c) => c.id === column.id);
  return Boolean(cv) && columnEmails(cv).some((e) => same(e, email));
}

module.exports = {
  ownerScope,
  ownerForNewItem,
  ownsItem,
  labelUnverified,
  UNVERIFIED_LABEL,
  UNVERIFIED_ITEM,
};
