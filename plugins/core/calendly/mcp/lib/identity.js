/**
 * Whose meetings a tool may read or cancel.
 *
 * Meetings are found in Calendly by the invitee's email, and an email typed in
 * the chat is only a claim: anyone who knows a customer's address could
 * otherwise read their meetings or cancel them. So the tools that read or
 * change a customer's meetings act only for the customer whose email Hay.chat
 * core verified for this conversation, sent with each call as
 * `_meta["chat.hay/customer"]` (see @hay/plugin-sdk/identity). The model
 * cannot set it: it is not an argument.
 *
 *  - verified: the verified email is the invitee. An `attendeeEmail` that names
 *    anyone else is refused, never silently swapped.
 *  - staff (dashboard playground, simulations): the org's own team is typing,
 *    so the email they give is used.
 *  - none: refused, with what the agent can still do (send a booking link).
 */

const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { callerIdentity, sameEmail } = require("@hay/plugin-sdk/identity");
const { cleanEmail } = require("./format");

const NOT_VERIFIED =
  "NOT DONE. The person in this conversation is not verified, so their Calendly meetings cannot " +
  "be read or cancelled here. Do not look anyone up by an email typed in the chat. They can " +
  "use the reschedule or cancel link in their Calendly confirmation email, or hand the " +
  "conversation to the team. Booking a new meeting still works.";

const NO_VERIFIED_EMAIL =
  "NOT DONE. The verified person in this conversation has no email on file, and Calendly " +
  "meetings are found by email. Hand the conversation to the team.";

const notThisCustomer = (verifiedEmail) =>
  "NOT DONE. That email is not the verified customer in this conversation " +
  `(${verifiedEmail}). Only their own meetings can be read or cancelled. If the person needs ` +
  "another attendee's meeting, hand the conversation to the team.";

/**
 * The invitee email this call may act for.
 * @param {{ _meta?: Record<string, unknown> } | undefined} extra  the MCP handler's extra
 * @param {string | undefined} asked  the attendeeEmail the model passed, if any
 * @returns {{ email: string, trust: "verified" | "staff" }}
 */
function inviteeEmailFor(extra, asked, field = "attendeeEmail") {
  const identity = callerIdentity(extra);
  if (identity.trust === "staff") {
    if (!asked || !String(asked).trim()) {
      throw toolError("BAD_INPUT", "Ask for the customer's email to look up their meetings.", {
        details: { field },
      });
    }
    return { email: cleanEmail(asked, field), trust: "staff" };
  }
  if (identity.trust !== "verified") throw toolError("PRECONDITION", NOT_VERIFIED);
  if (!identity.email) throw toolError("PRECONDITION", NO_VERIFIED_EMAIL);
  const verifiedEmail = identity.email.trim().toLowerCase();
  if (asked && String(asked).trim() && !sameEmail(String(asked).trim(), verifiedEmail)) {
    throw toolError("PRECONDITION", notThisCustomer(verifiedEmail));
  }
  return { email: verifiedEmail, trust: "verified" };
}

/**
 * Throws unless the caller may open a meeting with these invitees: staff
 * always, a verified customer only when one invitee has their email. The
 * refusal never echoes anything from the meeting.
 * @param {{ _meta?: Record<string, unknown> } | undefined} extra
 * @param {Array<{ email?: string }>} invitees
 */
function assertInviteeOf(extra, invitees) {
  const identity = callerIdentity(extra);
  if (identity.trust === "staff") return { trust: "staff", email: null };
  if (identity.trust !== "verified") throw toolError("PRECONDITION", NOT_VERIFIED);
  if (!identity.email) throw toolError("PRECONDITION", NO_VERIFIED_EMAIL);
  if (!invitees.some((inv) => sameEmail(inv.email, identity.email))) {
    throw toolError(
      "PRECONDITION",
      "NOT DONE. That meeting does not belong to the verified customer in this conversation. " +
        "Do not share anything about it. Use list_bookings to find their own meetings.",
    );
  }
  return { trust: "verified", email: identity.email.trim().toLowerCase() };
}

/** The verified customer's email, if any (used to default the attendee of a new booking). */
function verifiedEmailOrNull(extra) {
  const identity = callerIdentity(extra);
  return identity.trust === "verified" && identity.email
    ? identity.email.trim().toLowerCase()
    : null;
}

module.exports = { inviteeEmailFor, assertInviteeOf, verifiedEmailOrNull, NOT_VERIFIED };
