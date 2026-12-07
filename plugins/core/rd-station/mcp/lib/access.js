/**
 * Who may read or change which RD Station contact (see @hay/plugin-sdk/identity).
 *
 * - Reads of a contact's profile or deals: staff, or the verified customer for
 *   their own email/phone only.
 * - Changes to an existing contact's fields or tags: the same rule, so a visitor
 *   cannot rewrite someone else's profile by typing their email.
 * - Capturing a lead (a conversion) and CRM deals, notes and tasks: anyone, as a
 *   website form would. Those tools return nothing about an existing record (no
 *   names, no ids) to a caller who is not staff or the verified owner. Such a
 *   caller's conversion cannot change an existing contact's profile, custom
 *   fields or tags, pick the conversion, or record consent (marketing.js).
 */

const { toolError } = require("@hay/plugin-sdk/tool-errors");
const {
  callerIdentity,
  lookupFor,
  ownsRecord,
  sameEmail,
  samePhone,
  NOT_VERIFIED,
} = require("@hay/plugin-sdk/identity");
const { contactKeys, normalizeEmail, normalizePhone } = require("./input");

/**
 * The email/phone a tool may act on for this caller: what was asked for staff,
 * the verified customer's own otherwise. Throws PRECONDITION for anyone else.
 */
function ownContactKeys(args, extra, { unverifiedHint } = {}) {
  const identity = callerIdentity(extra);
  if (identity.trust === "staff") return { identity, keys: contactKeys(args) };
  if (identity.trust !== "verified") {
    throw toolError("PRECONDITION", unverifiedHint ? `${NOT_VERIFIED} ${unverifiedHint}` : NOT_VERIFIED);
  }
  // Validate what was typed, then act on the verified customer's own details.
  const asked = {
    email: args.email ? contactKeys({ email: args.email }).email : undefined,
    phone: args.phone ? contactKeys({ phone: args.phone }).phone : undefined,
  };
  const own = lookupFor(identity, asked);
  const keys = { email: normalizeEmail(own.email || ""), phone: normalizePhone(own.phone || "") };
  if (!keys.email && !keys.phone) {
    throw toolError("PRECONDITION", "The verified customer has no email or phone on file.");
  }
  return { identity, keys };
}

/** May this caller see details of a record with these emails/phones? */
function maySee(identity, emails, phones) {
  return ownsRecord(identity, { emails, phones });
}

/**
 * Whether the verified customer is the one these email/phone belong to: every
 * key given must be theirs. Staff are not "the customer" here (see marketing.js:
 * consent is the customer's own word only).
 */
function isVerifiedOwner(identity, keys) {
  if (identity.trust !== "verified" || (!keys.email && !keys.phone)) return false;
  if (keys.email && !sameEmail(keys.email, identity.email)) return false;
  if (keys.phone && !samePhone(keys.phone, identity.phone)) return false;
  return true;
}

module.exports = { ownContactKeys, maySee, callerIdentity, isVerifiedOwner };
