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
 */

const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { callerIdentity, lookupFor, ownsRecord, NOT_VERIFIED } = require("@hay/plugin-sdk/identity");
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

module.exports = { ownEmail, owns, callerIdentity };
