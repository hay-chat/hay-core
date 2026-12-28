/**
 * Who may use a tool. Hay.chat core sends the conversation's identity with every
 * call (see @hay/plugin-sdk/identity); the model cannot set it. The helpdesk's
 * directory and set-up are for the team (staff). A customer reaches only the
 * tickets they are the requester of.
 */
import identityHelper from "@hay/plugin-sdk/identity";
import toolErrors from "@hay/plugin-sdk/tool-errors";
import { zendeskClient } from "../zendesk-client.js";

const { callerIdentity, assertOwnsRecord } = identityHelper;
const { toolError } = toolErrors;

export function staffOnly(extra) {
  if (callerIdentity(extra).trust !== "staff") {
    throw toolError("PRECONDITION", "Only the support team can use this tool.");
  }
}

/** The ticket, once the caller is staff or its requester. */
export async function loadOwnTicket(id, extra) {
  const identity = callerIdentity(extra);
  // An unverified caller owns nothing: refuse before reading the ticket.
  if (identity.trust === "none") assertOwnsRecord(identity, { emails: [], phones: [] });
  const result = await zendeskClient.getTicket(id);
  if (identity.trust !== "staff") {
    const { user } = await zendeskClient.getUser(result.ticket.requester_id);
    assertOwnsRecord(identity, { emails: [user.email], phones: [user.phone] });
  }
  return result;
}

/**
 * The search for the verified customer's own tickets. The address goes into
 * Zendesk's query syntax, so it must be one plain email with no separators or
 * wildcards.
 */
export function ownTicketsQuery(identity) {
  const email = identity.trust === "verified" ? identity.email : null;
  if (!email || !/^[^\s"*:<>()]+@[^\s"*:<>()@]+$/.test(email)) {
    throw toolError(
      "PRECONDITION",
      "Tickets can only be listed for a customer with a verified email address.",
    );
  }
  return `type:ticket requester:${email}`;
}
