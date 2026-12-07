/**
 * Whose Mailchimp contact a tool may read or change.
 *
 * Contacts are found by email, and an email typed in the chat is only a claim:
 * anyone who knows a customer's address could otherwise read their profile,
 * unsubscribe them or retag them. So the tools that read or change an existing
 * contact act only for the customer Hay.chat core verified for this
 * conversation, sent with each call as `_meta["chat.hay/customer"]` (see
 * @hay/plugin-sdk/identity). The model cannot set it: it is not an argument.
 *
 *  - verified: the verified email is the contact. An email naming anyone else
 *    is refused, never silently swapped.
 *  - staff (dashboard playground, simulations): the org's own team is typing,
 *    so the email they give is used.
 *  - none: refused, with what the agent can still do.
 *
 * Subscribing a new address works for anyone, as the audience's own signup
 * form does, but only the verified owner of the address subscribes without
 * confirming: for anyone else (staff included) the new contact is `pending`,
 * so Mailchimp emails the address and its owner opts in. A caller who is not
 * staff or the owner gets one answer whether or not the address is already on
 * the audience, and an existing contact is changed only for staff or its owner.
 */

const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { callerIdentity, sameEmail } = require("@hay/plugin-sdk/identity");
const { cleanEmail } = require("./format");

const NOT_VERIFIED =
  "NOT DONE. The person in this conversation is not verified, so their Mailchimp contact cannot " +
  "be read or changed here. Do not look anyone up by an email typed in the chat. They can use the " +
  "unsubscribe or 'update your preferences' link at the bottom of any Mailchimp email, or hand " +
  "the conversation to the team.";

const NO_VERIFIED_EMAIL =
  "NOT DONE. The verified person in this conversation has no email on file, and Mailchimp " +
  "contacts are found by email. Hand the conversation to the team.";

const notThisCustomer = (verifiedEmail) =>
  "NOT DONE. That email is not the verified customer in this conversation " +
  `(${verifiedEmail}). Only their own Mailchimp contact can be read or changed. If they need ` +
  "another address changed, they can use the link at the bottom of a Mailchimp email sent to it.";

/**
 * The contact email this call may read or change.
 * @param {{ _meta?: Record<string, unknown> } | undefined} extra  the MCP handler's extra
 * @param {string | undefined} asked  the email the model passed, if any
 * @returns {{ email: string, trust: "verified" | "staff" }}
 */
function contactEmailFor(extra, asked) {
  const identity = callerIdentity(extra);
  if (identity.trust === "staff") {
    if (!asked || !String(asked).trim()) {
      throw toolError(
        "BAD_INPUT",
        "Ask for the customer's email to find their Mailchimp contact.",
        {
          details: { field: "email" },
        },
      );
    }
    return { email: cleanEmail(asked), trust: "staff" };
  }
  if (identity.trust !== "verified") throw toolError("PRECONDITION", NOT_VERIFIED);
  if (!identity.email) throw toolError("PRECONDITION", NO_VERIFIED_EMAIL);
  const verifiedEmail = identity.email.trim().toLowerCase();
  if (asked && String(asked).trim() && !sameEmail(String(asked).trim(), verifiedEmail)) {
    throw toolError("PRECONDITION", notThisCustomer(verifiedEmail));
  }
  return { email: verifiedEmail, trust: "verified" };
}

/** May this caller change the existing contact with this email? Staff, or its verified owner. */
function mayChangeContact(extra, email) {
  const identity = callerIdentity(extra);
  if (identity.trust === "staff") return true;
  return identity.trust === "verified" && sameEmail(identity.email, email);
}

/**
 * Is the caller the verified customer this email belongs to? Only then is a
 * subscription their own consent; for anyone else (staff included) Mailchimp
 * must ask the address's owner to confirm.
 */
function isVerifiedOwner(extra, email) {
  const identity = callerIdentity(extra);
  return identity.trust === "verified" && sameEmail(identity.email, email);
}

/** Is the caller the org's own team (dashboard playground, simulations)? */
const isStaff = (extra) => callerIdentity(extra).trust === "staff";

/** The verified customer's email, if any (the default address to subscribe). */
function verifiedEmailOrNull(extra) {
  const identity = callerIdentity(extra);
  return identity.trust === "verified" && identity.email
    ? identity.email.trim().toLowerCase()
    : null;
}

module.exports = {
  contactEmailFor,
  mayChangeContact,
  isVerifiedOwner,
  isStaff,
  verifiedEmailOrNull,
  NOT_VERIFIED,
};
