/**
 * Shopper identity checks. The check runs in the tool, not the prompt: without
 * a match nothing is returned.
 *
 *  - matchIdentity: the shopper proves they own an order by giving the email or
 *    phone on it (D10-3 payment links).
 *  - callerIdentity / ownsRecord: the customer Hay.chat core verified for this
 *    conversation (a signed webchat customer, or the sender a channel provider
 *    named), sent with every tool call as `_meta["chat.hay/customer"]`, apart
 *    from the model-written arguments. A tool that returns a customer's personal
 *    data (toolRisk `customerData`) returns only records it matches.
 */

const { toolError } = require("../tool-errors/index.cjs");

/** Where core puts the verified customer in a tool call's MCP `_meta`. */
const CUSTOMER_META_KEY = "chat.hay/customer";

const NOT_VERIFIED =
  "The customer in this conversation is not verified, so customer records cannot be looked up.";
const NOT_THIS_CUSTOMER =
  "That is not the verified customer in this conversation. Only their own records can be looked up.";

const sameEmail = (a, b) =>
  Boolean(a) && Boolean(b) && String(a).trim().toLowerCase() === String(b).trim().toLowerCase();

const digits = (s) => String(s || "").replace(/\D/g, "");

/** The last 8 digits of a phone number, for building search queries (not for matching). */
const phoneKey = (phone) => digits(phone).slice(-8);

/**
 * A Brazilian mobile as area code + the 8 digits it had before the ninth digit
 * was added, so both forms give the same value; null for anything else. Country
 * code 55 is optional, except after a "+", which must be followed by it.
 */
const brazilianMobile = (phone) => {
  const match = /^(55)?([1-9]{2})9?([6-9]\d{7})$/.exec(digits(phone));
  if (!match) return null;
  const [, country, area, line] = match;
  if (!country && String(phone).trim().startsWith("+")) return null;
  return area + line;
};

/**
 * Same number, ignoring formatting. The shorter one (at least 8 digits, e.g.
 * stored without country or area code) must be the end of the longer one, or
 * both must be the same Brazilian mobile with and without its ninth digit.
 */
const samePhone = (a, b) => {
  const [short, long] = [digits(a), digits(b)].sort((x, y) => x.length - y.length);
  if (short.length >= 8 && long.endsWith(short)) return true;
  const mobile = brazilianMobile(a);
  return mobile !== null && mobile === brazilianMobile(b);
};

/**
 * "email" | "phone" when the given email/phone matches one on the order, else null.
 * @param {{ emails: unknown[], phones: unknown[] }} onOrder
 * @param {{ email?: string, phone?: string }} given
 */
function matchIdentity(onOrder, { email, phone } = {}) {
  if (email && (onOrder.emails || []).some((e) => sameEmail(e, email))) return "email";
  if (phone && (onOrder.phones || []).some((p) => samePhone(p, phone))) return "phone";
  return null;
}

/** True when the shopper gave something we can match on. */
const hasIdentity = ({ email, phone } = {}) => Boolean(email) || phoneKey(phone).length === 8;

const str = (value) => (typeof value === "string" && value.trim() ? value.trim() : null);

/**
 * The verified customer core sent with this call, read from the MCP handler's
 * `extra._meta`. Anything missing or malformed reads as `{ trust: "none" }`.
 * @param {{ _meta?: Record<string, unknown> } | undefined} extra
 * @returns {{ trust: "verified", source: string, externalId: string|null, email: string|null, phone: string|null } | { trust: "staff" } | { trust: "none" }}
 */
function callerIdentity(extra) {
  const raw = extra && extra._meta && extra._meta[CUSTOMER_META_KEY];
  if (!raw || typeof raw !== "object") return { trust: "none" };
  if (raw.trust === "staff") return { trust: "staff" };
  if (raw.trust !== "verified") return { trust: "none" };
  return {
    trust: "verified",
    source: String(raw.source || ""),
    externalId: str(raw.externalId),
    email: str(raw.email),
    phone: str(raw.phone),
  };
}

/**
 * May this caller see a record with these emails/phones? Staff see any record;
 * a verified customer only one whose email or phone matches theirs; nobody
 * else sees any.
 * @param {ReturnType<typeof callerIdentity>} identity
 * @param {{ emails: unknown[], phones: unknown[] }} onRecord
 */
function ownsRecord(identity, onRecord) {
  if (identity.trust === "staff") return true;
  if (identity.trust !== "verified") return false;
  return matchIdentity(onRecord, { email: identity.email, phone: identity.phone }) !== null;
}

/**
 * The email/phone a customer lookup may search by: whatever was asked for
 * staff, the verified customer's own otherwise. Asking for anyone else's is
 * refused (PRECONDITION) rather than silently answered with the verified
 * customer's; so is a caller nobody verified.
 * @param {ReturnType<typeof callerIdentity>} identity
 * @param {{ email?: string, phone?: string }} asked
 * @returns {{ email?: string|null, phone?: string|null }}
 */
function lookupFor(identity, { email, phone } = {}) {
  if (identity.trust === "staff") return { email, phone };
  if (identity.trust !== "verified") throw toolError("PRECONDITION", NOT_VERIFIED);
  if (
    (email && !sameEmail(email, identity.email)) ||
    (phone && !samePhone(phone, identity.phone))
  ) {
    throw toolError("PRECONDITION", NOT_THIS_CUSTOMER);
  }
  if (!identity.email && !identity.phone) {
    throw toolError(
      "PRECONDITION",
      "The verified customer has no email or phone on file to look their records up by.",
    );
  }
  return { email: identity.email, phone: identity.phone };
}

/**
 * The email an email-only lookup may search by (see lookupFor). Throws when
 * the verified customer has no email on file; staff get what they asked for.
 * @param {ReturnType<typeof callerIdentity>} identity
 * @param {string | undefined} asked
 * @returns {string}
 */
function verifiedEmail(identity, asked) {
  const { email } = lookupFor(identity, { email: asked });
  if (!email && identity.trust !== "staff") {
    throw toolError(
      "PRECONDITION",
      "The verified customer has no email on file to look their orders up by.",
    );
  }
  return email;
}

/**
 * Throws (PRECONDITION) unless this caller may see a record with these
 * emails/phones (see ownsRecord).
 * @param {ReturnType<typeof callerIdentity>} identity
 * @param {{ emails: unknown[], phones: unknown[] }} onRecord
 */
function assertOwnsRecord(identity, onRecord) {
  if (identity.trust === "none") throw toolError("PRECONDITION", NOT_VERIFIED);
  if (!ownsRecord(identity, onRecord)) throw toolError("PRECONDITION", NOT_THIS_CUSTOMER);
}

/**
 * Gate for a tool that reads or changes one record (an order) holding personal
 * data. Runs on the fetched record, before anything is returned or changed: the
 * caller must be staff, the verified customer core sent (matching the record),
 * or the shopper must have given an email/phone that matches the record.
 * Otherwise it throws a PII-free PRECONDITION error; never echo anything from
 * the record in it.
 * @param {ReturnType<typeof callerIdentity>} identity
 * @param {{ emails: unknown[], phones: unknown[] }} onRecord
 * @param {{ email?: string, phone?: string }} given What the shopper typed, from the tool args.
 */
function assertRecordAccess(identity, onRecord, given = {}) {
  if (ownsRecord(identity, onRecord)) return;
  if (!hasIdentity(given)) {
    throw toolError(
      "PRECONDITION",
      "Ask the customer for the email or phone used on the order first; the order can only " +
        "be opened or changed after it matches.",
      { details: { reason: "IDENTITY_REQUIRED" } },
    );
  }
  if (!matchIdentity(onRecord, given)) {
    throw toolError(
      "PRECONDITION",
      "The email/phone given does not match this order. Nothing about the order can be shared " +
        "or changed; do not reveal or hint at any email, phone, name or address on the order. " +
        "Ask the customer to confirm the email used at checkout, or hand off to the team.",
      { details: { reason: "IDENTITY_MISMATCH" } },
    );
  }
}

/** Descriptions for the `email` / `phone` arguments such a tool takes. */
const SHOPPER_EMAIL_HINT = "Email the customer gave you for this order.";
const SHOPPER_PHONE_HINT = "Phone the customer gave you for this order.";

module.exports = {
  CUSTOMER_META_KEY,
  assertRecordAccess,
  SHOPPER_EMAIL_HINT,
  SHOPPER_PHONE_HINT,
  NOT_VERIFIED,
  sameEmail,
  samePhone,
  phoneKey,
  digits,
  matchIdentity,
  hasIdentity,
  callerIdentity,
  ownsRecord,
  lookupFor,
  verifiedEmail,
  assertOwnsRecord,
};
