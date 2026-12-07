/**
 * Which contact a tool may act for.
 *
 * A contact is found in ActiveCampaign by email, and an email typed in the
 * chat is only a claim: anyone who knows a customer's address could otherwise
 * read their tags, lists and deals, or subscribe, unsubscribe and tag them. So
 * every tool acts only for the customer whose email Hay.chat core verified for
 * this conversation (a signed webchat customer, or the sender a channel
 * provider named), sent with each call as `_meta["chat.hay/customer"]` (see
 * @hay/plugin-sdk/identity). The model cannot set it: it is not an argument.
 *
 *  - verified: the verified email is the contact. An `email` argument that
 *    names anyone else is refused, never silently swapped.
 *  - staff (dashboard playground, simulations): the org's own team is typing,
 *    so the `email` they give is used.
 *  - none: refused.
 */

const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { callerIdentity, sameEmail } = require("@hay/plugin-sdk/identity");
const { cleanEmail } = require("./format");

const NOT_VERIFIED =
  "NOT DONE. The person in this conversation is not verified, so their ActiveCampaign contact " +
  "cannot be read or changed here. Do not act on an email typed in the chat. To stop marketing " +
  "emails they can use the unsubscribe link at the bottom of any email; otherwise hand the " +
  "conversation to the team.";

const NO_VERIFIED_EMAIL =
  "NOT DONE. The verified person in this conversation has no email on file, and ActiveCampaign " +
  "contacts are found by email. Hand the conversation to the team.";

const notThisContact = (verifiedEmail) =>
  "NOT DONE. That email is not the verified customer in this conversation " +
  `(${verifiedEmail}). Only their own contact can be read or changed. Do not act for anyone ` +
  "else; if the person needs that, hand the conversation to the team.";

/**
 * The email this call may act for.
 * @param {{ _meta?: Record<string, unknown> } | undefined} extra  the MCP handler's extra
 * @param {string | undefined} asked  the email the model passed, if any
 * @returns {string}
 */
function contactEmailFor(extra, asked) {
  const identity = callerIdentity(extra);
  if (identity.trust === "staff") {
    if (!asked) {
      throw toolError("BAD_INPUT", "Ask for the customer's email to find their contact.", {
        details: { field: "email" },
      });
    }
    return cleanEmail(asked);
  }
  if (identity.trust !== "verified") throw toolError("PRECONDITION", NOT_VERIFIED);
  if (!identity.email) throw toolError("PRECONDITION", NO_VERIFIED_EMAIL);
  const verified = identity.email.trim().toLowerCase();
  if (asked && !sameEmail(String(asked).trim(), verified)) {
    throw toolError("PRECONDITION", notThisContact(verified));
  }
  return verified;
}

/** Whether this call comes from the org's own team (dashboard playground, simulations). */
const isStaff = (extra) => callerIdentity(extra).trust === "staff";

/**
 * The email a subscription (an opt-in) may be recorded for: only the verified
 * customer's own. Consent is the customer's own word; a staff member or the
 * model typing an address is not it, so staff are refused too.
 */
function consentEmailFor(extra, asked) {
  if (isStaff(extra)) throw toolError("PRECONDITION", NOT_OWN_CONSENT);
  return contactEmailFor(extra, asked);
}

const NOT_OWN_CONSENT =
  "NOT DONE. A list subscription is the customer's own consent, so it is only recorded for the " +
  "verified customer in a live conversation, never for an email typed here. Add them through " +
  "your sign-up form or in ActiveCampaign.";

module.exports = { contactEmailFor, consentEmailFor, isStaff, NOT_VERIFIED };
