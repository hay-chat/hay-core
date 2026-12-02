/**
 * Which member a tool may act for.
 *
 * A member is found in Spacebring by email, and an email typed in the chat is
 * only a claim: anyone who knows a member's address could otherwise read their
 * bookings and credits or book, move and invite guests in their name. So every
 * tool that reads or changes a member's data acts only for the member whose
 * email Hay.chat core verified for this conversation (a signed webchat
 * customer, or the sender a channel provider named), sent with each call as
 * `_meta["chat.hay/customer"]` (see @hay/plugin-sdk/identity). The model cannot
 * set it: it is not an argument.
 *
 *  - verified: the verified email is the member. A `member_email` argument that
 *    names anyone else is refused, never silently swapped.
 *  - staff (dashboard playground, simulations): the org's own team is typing,
 *    so the `member_email` they give is used.
 *  - none: refused.
 */

const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { callerIdentity, sameEmail } = require("@hay/plugin-sdk/identity");
const { cleanEmail } = require("./format");
const { findMember } = require("./spacebring");

const NOT_VERIFIED =
  "NOT DONE. The person in this conversation is not verified, so member bookings, credits, " +
  "guests and tickets cannot be read or changed here. Do not look anyone up by an email typed " +
  "in the chat. Tell them they can sign in to the member portal and open the chat from there, " +
  "or hand the conversation to the team. House questions (Wi-Fi, events, perks, plans, free " +
  "rooms) can still be answered.";

const NO_VERIFIED_EMAIL =
  "NOT DONE. The verified person in this conversation has no email on file, and Spacebring " +
  "members are found by email, so their membership cannot be opened here. Hand the " +
  "conversation to the team.";

const notThisMember = (verifiedEmail) =>
  "NOT DONE. That email is not the verified member in this conversation " +
  `(${verifiedEmail}). Only their own bookings, guests and tickets can be read or changed. ` +
  "Do not act for another member; if the person needs that, hand the conversation to the team.";

/**
 * The email this call may act for, and whether it came from a verified identity.
 * @param {{ _meta?: Record<string, unknown> } | undefined} extra  the MCP handler's extra
 * @param {string | undefined} asked  the member_email the model passed, if any
 * @param {string} [field]
 * @returns {{ email: string, verified: boolean }}
 */
function memberEmailFor(extra, asked, field = "member_email") {
  const identity = callerIdentity(extra);
  if (identity.trust === "staff") {
    if (!asked) {
      throw toolError("BAD_INPUT", "Ask for the member's email to look them up.", {
        details: { field },
      });
    }
    return { email: cleanEmail(asked, field), verified: false };
  }
  if (identity.trust !== "verified") throw toolError("PRECONDITION", NOT_VERIFIED);
  if (!identity.email) throw toolError("PRECONDITION", NO_VERIFIED_EMAIL);
  const verifiedEmail = identity.email.trim().toLowerCase();
  if (asked && !sameEmail(String(asked).trim(), verifiedEmail)) {
    throw toolError("PRECONDITION", notThisMember(verifiedEmail));
  }
  return { email: verifiedEmail, verified: true };
}

/**
 * The Spacebring member at the location for an email from memberEmailFor. For a
 * verified caller with no membership under that email, the agent is told not
 * to try another address.
 * @param {{ email: string, verified: boolean }} who
 */
async function findMemberFor({ email, verified }, location) {
  try {
    return await findMember(email, location);
  } catch (err) {
    if (verified && err && err.code === "NOT_FOUND") {
      throw toolError(
        "NOT_FOUND",
        `The verified email ${email} has no membership at ${location.name}. Do not look the ` +
          "member up by another email typed in the chat. If they sign in to Spacebring with a " +
          "different address, hand the conversation to the team. If they are not a member yet, " +
          "offer the plans (spacebring_list_plans).",
      );
    }
    throw err;
  }
}

module.exports = { memberEmailFor, findMemberFor, NOT_VERIFIED };
