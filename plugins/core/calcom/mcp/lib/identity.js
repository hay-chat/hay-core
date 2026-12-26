/**
 * Whose bookings a tool may read or change.
 *
 * Cal.com bookings are found by the attendee's email, and an email typed in the
 * chat is only a claim. So the tools that read or change bookings act only for
 * an attendee whose email Hay.chat core verified for this conversation, sent
 * with each call as `_meta["chat.hay/customer"]` (see @hay/plugin-sdk/identity).
 * The model cannot set it: it is not an argument.
 *
 *  - verified: the verified email is the attendee. An `attendeeEmail` that names
 *    anyone else is refused, never silently swapped.
 *  - staff (dashboard playground, simulations): the org's own team is typing,
 *    so any booking and any filter is allowed.
 *  - none: refused.
 */

const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { callerIdentity, sameEmail } = require("@hay/plugin-sdk/identity");

const cleanEmail = (value) => String(value).trim().toLowerCase();

const NOT_VERIFIED =
  "NOT DONE. The person in this conversation is not verified, so their Cal.com bookings cannot " +
  "be read or changed here. Do not look anyone up by an email typed in the chat. They can " +
  "use the reschedule or cancel link in their Cal.com confirmation email, or hand the " +
  "conversation to the team. Booking a new meeting still works.";

const NO_VERIFIED_EMAIL =
  "NOT DONE. The verified person in this conversation has no email on file, and Cal.com " +
  "bookings are found by email. Hand the conversation to the team.";

const notThisCustomer = (verifiedEmail) =>
  "NOT DONE. That email is not the verified customer in this conversation " +
  `(${verifiedEmail}). Only their own bookings can be read or changed. If the person needs ` +
  "another attendee's booking, hand the conversation to the team.";

function verifiedCustomerEmail(identity) {
  if (identity.trust !== "verified") throw toolError("PRECONDITION", NOT_VERIFIED);
  if (!identity.email) throw toolError("PRECONDITION", NO_VERIFIED_EMAIL);
  return cleanEmail(identity.email);
}

/**
 * The attendee email this call may search by. Staff get what they asked for,
 * including no filter.
 * @param {{ _meta?: Record<string, unknown> } | undefined} extra  the MCP handler's extra
 * @param {string | undefined} asked  the attendeeEmail the model passed, if any
 * @returns {{ email: string | undefined, trust: "verified" | "staff" }}
 */
function inviteeEmailFor(extra, asked) {
  const identity = callerIdentity(extra);
  if (identity.trust === "staff") return { email: asked, trust: "staff" };
  const email = verifiedCustomerEmail(identity);
  if (asked && String(asked).trim() && !sameEmail(asked, email)) {
    throw toolError("PRECONDITION", notThisCustomer(email));
  }
  return { email, trust: "verified" };
}

/**
 * Throws unless the caller may open a booking with these attendees: staff
 * always, a verified customer only when one attendee has their email. A missing
 * list counts as not theirs. The refusal never echoes anything from the booking.
 * @param {{ _meta?: Record<string, unknown> } | undefined} extra
 * @param {Array<{ email?: string }> | undefined} attendees
 */
function assertAttendeeOf(extra, attendees) {
  const identity = callerIdentity(extra);
  if (identity.trust === "staff") return;
  const email = verifiedCustomerEmail(identity);
  if (!Array.isArray(attendees) || !attendees.some((a) => sameEmail(a?.email, email))) {
    throw toolError(
      "PRECONDITION",
      "NOT DONE. That booking does not belong to the verified customer in this conversation. " +
        "Do not share anything about it. Use list_bookings to find their own bookings.",
    );
  }
}

module.exports = { inviteeEmailFor, assertAttendeeOf };
