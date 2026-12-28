/**
 * Who a tool may act for.
 *
 * Purchases, subscriptions and course progress are a buyer's personal data,
 * and refunds and cancellations act on their money. An email typed in the
 * chat is only a claim, so:
 *
 *  - Lookups BY EMAIL (list a buyer's purchases, subscriptions, course access)
 *    run only for the customer Hay.chat core verified for this conversation
 *    (`_meta["chat.hay/customer"]`, see @hay/plugin-sdk/identity), or for the
 *    org's own staff in the playground. The model cannot set that identity.
 *  - Tools on ONE record (a transaction code, a subscriber code) also accept an
 *    unverified shopper who gives the email or phone on that record, like a
 *    store's "order number + email" lookup. Checked on the fetched record,
 *    before anything is returned or changed.
 */

const { toolError } = require("@hay/plugin-sdk/tool-errors");
const {
  callerIdentity,
  sameEmail,
  hasIdentity,
  assertRecordAccess,
} = require("@hay/plugin-sdk/identity");
const { cleanEmail } = require("./format");
const { buyerContacts, purchaseByTransaction } = require("./hotmart");

const NOT_VERIFIED =
  "NOT DONE. The customer in this conversation is not verified, so their purchases cannot be " +
  "listed by email. Ask for the transaction code of the purchase (it starts with HP and is in " +
  "the Hotmart purchase email) and the email used to buy, then call hotmart_get_purchase. Do " +
  "not look anyone up by an email typed in the chat.";

/**
 * The email a by-email lookup may search: the verified customer's own (an
 * `asked` email that differs is refused), or whatever staff asked for.
 * @param {{ _meta?: Record<string, unknown> } | undefined} extra
 * @param {string | undefined} asked
 */
function lookupEmail(extra, asked) {
  const identity = callerIdentity(extra);
  if (identity.trust === "staff") {
    if (!asked) {
      throw toolError("BAD_INPUT", "Ask for the buyer's email to look them up.", {
        details: { field: "email" },
      });
    }
    return cleanEmail(asked);
  }
  if (identity.trust !== "verified") throw toolError("PRECONDITION", NOT_VERIFIED);
  if (!identity.email) {
    throw toolError(
      "PRECONDITION",
      "NOT DONE. The verified customer has no email on file, and Hotmart finds buyers by email. " +
        "Ask for the transaction code (HP…) and use hotmart_get_purchase, or hand off.",
    );
  }
  if (asked && !sameEmail(String(asked).trim(), identity.email)) {
    throw toolError(
      "PRECONDITION",
      `NOT DONE. That email is not the verified customer in this conversation (${identity.email}). ` +
        "Only their own purchases can be looked up. If they bought with another email, ask for " +
        "the transaction code (HP…) and that email, then use hotmart_get_purchase.",
    );
  }
  return identity.email.trim().toLowerCase();
}

/**
 * Throws a PII-free PRECONDITION unless this caller may open/change a record
 * with these contacts (see the module comment).
 * @param {{ _meta?: Record<string, unknown> } | undefined} extra
 * @param {{ emails: unknown[], phones: unknown[] }} contacts
 * @param {{ email?: string, phone?: string }} given  what the shopper typed
 */
function assertAccess(extra, contacts, given) {
  assertRecordAccess(callerIdentity(extra), contacts, given);
}

/**
 * Gate one purchase (a sales/history item). The buyer's email is on the item;
 * their phone only on the participants endpoint, which is read only when the
 * email did not match and there is a phone to compare.
 */
async function assertPurchaseAccess(extra, item, given) {
  const byEmail = { emails: [item.buyer?.email].filter(Boolean), phones: [] };
  try {
    assertAccess(extra, byEmail, given);
    return;
  } catch (err) {
    const identity = callerIdentity(extra);
    const phone = given.phone || (identity.trust === "verified" ? identity.phone : null);
    if (!phone) throw err;
  }
  assertAccess(extra, await buyerContacts(item, { withPhones: true }), given);
}

/**
 * The purchase with this transaction code, once the caller may see it. A shopper
 * who gave nothing to match is refused before Hotmart is asked, and only staff
 * learn that a code does not exist: everyone else gets the answer a purchase
 * that does not match them gets.
 */
async function openPurchase(extra, transaction, given, now) {
  const identity = callerIdentity(extra);
  // No contacts match nobody, so this throws the same refusal a real record would.
  const refuse = () => assertAccess(extra, { emails: [], phones: [] }, given);
  if (identity.trust === "none" && !hasIdentity(given)) refuse();
  let item;
  try {
    item = await purchaseByTransaction(transaction, now);
  } catch (err) {
    if (identity.trust !== "staff" && err.code === "NOT_FOUND") refuse();
    throw err;
  }
  await assertPurchaseAccess(extra, item, given);
  return item;
}

module.exports = { lookupEmail, assertAccess, openPurchase, NOT_VERIFIED };
