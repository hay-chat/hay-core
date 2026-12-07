/**
 * Whose Pipedrive records a tool call may read or change.
 *
 * An email typed in the chat is only a claim. Hay.chat core sends the customer
 * it verified for the conversation (a signed webchat customer, or the sender a
 * channel provider named) with every call as `_meta["chat.hay/customer"]` (see
 * @hay/plugin-sdk/identity); the model cannot set it.
 *
 *  - Reading a contact (`pipedrive_get_contact`) and changing one (contact
 *    details, deals, stages): staff, or the verified customer whose email or
 *    phone is on the person. Nobody else.
 *  - Capturing a lead, adding a note or scheduling a follow-up on the person the
 *    customer named: anyone, because these only add records for the team. The
 *    answer then reveals nothing about an existing person unless the caller is
 *    staff or that verified customer.
 */

const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { callerIdentity, lookupFor, ownsRecord } = require("@hay/plugin-sdk/identity");
const { cleanEmail, cleanPhone } = require("./format");
const { contactsOf, resolvePerson } = require("./pipedrive");

const NOT_VERIFIED =
  "NOT DONE. The customer in this conversation is not verified, so their Pipedrive contact, " +
  "deals and pipeline cannot be read or changed here. Do not look anyone up by an email typed " +
  "in the chat. To pass a sales question to the team, use pipedrive_create_lead; to record " +
  "something for the team, use pipedrive_add_note.";

const NOT_THIS_CUSTOMER =
  "NOT DONE. That contact is not the verified customer in this conversation. Only their own " +
  "Pipedrive records can be read or changed. Do not reveal anything about the other contact.";

/** The caller core verified, from the MCP handler's `extra`. */
const identityOf = (extra) => callerIdentity(extra);

/** Whether this caller may see the person's details. */
const canSee = (identity, person) => ownsRecord(identity, contactsOf(person));

/** Throws unless the caller is staff or the verified customer on this person. */
function assertMayAccess(identity, person) {
  if (identity.trust === "staff") return;
  if (identity.trust !== "verified") throw toolError("PRECONDITION", NOT_VERIFIED);
  if (!canSee(identity, person)) throw toolError("PRECONDITION", NOT_THIS_CUSTOMER);
}

/**
 * The email/phone a read or change may search by: what staff asked for, the
 * verified customer's own otherwise (anyone else's is refused).
 */
function keysForAccess(identity, args) {
  const asked = { email: cleanEmail(args.email), phone: cleanPhone(args.phone) };
  if (identity.trust === "none") throw toolError("PRECONDITION", NOT_VERIFIED);
  const keys = lookupFor(identity, asked);
  // A verified customer asked by phone only: search by the phone they gave.
  if (identity.trust === "verified" && !asked.email && asked.phone) {
    return { email: undefined, phone: keys.phone };
  }
  return { email: keys.email || undefined, phone: keys.phone || undefined };
}

/** The email/phone the customer named, for tools anyone may use (leads, notes, follow-ups). */
function keysAsGiven(args) {
  return { email: cleanEmail(args.email), phone: cleanPhone(args.phone) };
}

function requireKey(keys, personId) {
  if (!keys.email && !keys.phone && (personId === undefined || personId === "")) {
    throw toolError("BAD_INPUT", "Ask the customer for their email or phone number first.", {
      details: { field: "email" },
    });
  }
}

/**
 * The person a change (deal, stage) is for: staff name anyone, a verified
 * customer only themselves. `person` is null when nobody matches.
 */
async function personToChange(identity, args) {
  const keys = keysForAccess(identity, args);
  const personId = identity.trust === "staff" ? args.person_id : undefined;
  if (identity.trust === "staff") requireKey(keys, personId);
  const { person, others } = await resolvePerson({ personId, ...keys });
  if (person) assertMayAccess(identity, person);
  return { person, others, keys };
}

/**
 * The person a note, follow-up or lead is added to: whoever has the email or
 * phone the customer gave. A person id is taken from staff, or from a verified
 * customer when it is their own record. `visible` says whether the answer may
 * show the person's details.
 */
async function personToAnnotate(identity, args) {
  const keys = keysAsGiven(args);
  const hasId = args.person_id !== undefined && args.person_id !== "";
  const personId = hasId && identity.trust !== "none" ? args.person_id : undefined;
  requireKey(keys, personId);
  const { person, others } = await resolvePerson({ personId, ...keys });
  if (person && personId !== undefined && identity.trust !== "staff") {
    assertMayAccess(identity, person);
  }
  const visible = Boolean(person) && (identity.trust === "staff" || canSee(identity, person));
  return { person, others, keys, visible };
}

module.exports = {
  NOT_VERIFIED,
  requireKey,
  personToChange,
  personToAnnotate,
  identityOf,
  canSee,
  assertMayAccess,
  keysForAccess,
  keysAsGiven,
};
