/**
 * Who may read or change which Drip subscriber (see @hay/plugin-sdk/identity).
 *
 * - Reading a subscriber, changing their details or tags, recording an event on
 *   them, unsubscribing them or starting them on a campaign or workflow: staff,
 *   or the verified customer of the conversation for their own email only. A
 *   visitor cannot read or rewrite someone else's subscriber by typing an email.
 * - Capturing a lead: anyone, as a signup form would. For an existing
 *   subscriber the caller does not own it only records the lead event, changes
 *   nothing else and returns nothing about the subscriber.
 * - Consent to marketing (a granted eu_consent, starting a campaign or
 *   workflow): only the verified customer for their own email. Not staff, and
 *   never on the model's word for an unverified visitor.
 */

const { toolError } = require("@hay/plugin-sdk/tool-errors");
const {
  callerIdentity,
  lookupFor,
  ownsRecord,
  sameEmail,
  NOT_VERIFIED,
} = require("@hay/plugin-sdk/identity");
const { requireEmail, normalizeEmail } = require("./input");

/**
 * The email a tool may act on for this caller: what was asked for staff, the
 * verified customer's own otherwise. Throws PRECONDITION for anyone else.
 */
function ownEmail(args, extra, { unverifiedHint } = {}) {
  const identity = callerIdentity(extra);
  if (identity.trust === "staff") return { identity, email: requireEmail(args.email) };
  if (identity.trust !== "verified") {
    throw toolError(
      "PRECONDITION",
      unverifiedHint ? `${NOT_VERIFIED} ${unverifiedHint}` : NOT_VERIFIED,
    );
  }
  const asked = args.email ? requireEmail(args.email) : undefined;
  const own = lookupFor(identity, { email: asked });
  const email = normalizeEmail(own.email || "");
  if (!email) {
    throw toolError(
      "PRECONDITION",
      "The verified customer has no email on file, and Drip finds subscribers by email. Ask a " +
        "team member to help.",
    );
  }
  return { identity, email };
}

/** May this caller see or change this subscriber? */
function owns(identity, subscriber) {
  return ownsRecord(identity, {
    emails: [subscriber.email],
    phones: [subscriber.phone, subscriber.sms_number].filter(Boolean),
  });
}

/**
 * Whether the caller is the verified customer whose email this is. Staff are
 * not "the customer": a marketing opt-in is the customer's own word, never
 * staff's or the model's.
 */
function isVerifiedOwner(identity, email) {
  return identity.trust === "verified" && sameEmail(email, identity.email);
}

const NOT_OWN_CONSENT =
  "NOT DONE. Signing someone up for marketing email is their own consent, so it is only done for " +
  "the verified customer of a live conversation, never for an email typed here.";

/** ownEmail, for an opt-in: only the verified customer, never staff. */
function consentEmail(args, extra, options) {
  if (callerIdentity(extra).trust === "staff") throw toolError("PRECONDITION", NOT_OWN_CONSENT);
  return ownEmail(args, extra, options);
}

module.exports = { ownEmail, consentEmail, owns, isVerifiedOwner, callerIdentity };
