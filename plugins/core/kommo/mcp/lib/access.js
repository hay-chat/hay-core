/**
 * Whose Kommo records a tool call may read or change.
 *
 * An email typed in the chat is only a claim. Hay.chat core sends the customer
 * it verified for the conversation (a signed webchat customer, or the sender a
 * channel provider named) with every call as `_meta["chat.hay/customer"]` (see
 * @hay/plugin-sdk/identity); the model cannot set it.
 *
 *  - Reading a contact and their leads, and moving a lead's stage: staff, or the
 *    verified customer whose email or phone is on the contact. Nobody else.
 *  - Creating a lead, adding a note or creating a task on the contact the
 *    customer named: anyone, because these only add records for the team. The
 *    answer then reveals nothing about an existing contact unless the caller is
 *    staff or that verified customer, and their text is marked
 *    "[Unverified chat input]" for the team.
 */

const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { callerIdentity, lookupFor, ownsRecord } = require("@hay/plugin-sdk/identity");
const { cleanEmail, cleanPhone, cleanId } = require("./format");
const { contactsOf, resolveContact, getContact, leadContactIds } = require("./kommo");

const NOT_VERIFIED =
  "NOT DONE. The customer in this conversation is not verified, so their Kommo contact and " +
  "leads cannot be read or changed here. Do not look anyone up by an email typed in the chat. " +
  "To pass a sales question to the team, use kommo_create_lead; to record something for the " +
  "team, use kommo_add_note.";

const NOT_THIS_CUSTOMER =
  "NOT DONE. That contact is not the verified customer in this conversation. Only their own " +
  "Kommo records can be read or changed. Do not reveal anything about the other contact.";

const NOT_THEIR_LEAD =
  "NOT DONE. That lead is not linked to the verified customer in this conversation. Only " +
  "their own leads can be read or changed.";

/** The caller core verified, from the MCP handler's `extra`. */
const identityOf = (extra) => callerIdentity(extra);

/** Whether this caller may see the contact's details. */
const canSee = (identity, contact) => ownsRecord(identity, contactsOf(contact));

/** Throws unless the caller is staff or the verified customer on this contact. */
function assertMayAccess(identity, contact) {
  if (identity.trust === "staff") return;
  if (identity.trust !== "verified") throw toolError("PRECONDITION", NOT_VERIFIED);
  if (!canSee(identity, contact)) throw toolError("PRECONDITION", NOT_THIS_CUSTOMER);
}

/** Throws unless the caller is staff or the verified customer on one of the lead's contacts. */
async function assertMayAccessLead(identity, lead) {
  if (identity.trust === "staff") return;
  if (identity.trust !== "verified") throw toolError("PRECONDITION", NOT_VERIFIED);
  for (const id of leadContactIds(lead).slice(0, 5)) {
    if (canSee(identity, await getContact(id))) return;
  }
  throw toolError("PRECONDITION", NOT_THEIR_LEAD);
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

/** The email/phone the customer named, for tools anyone may use (leads, notes, tasks). */
function keysAsGiven(args) {
  return { email: cleanEmail(args.email), phone: cleanPhone(args.phone) };
}

/** Text from a caller who is not staff or the verified contact, marked for the team. */
const unverified = (text) => `[Unverified chat input] ${text}`;

function requireKey(keys, contactId) {
  if (!keys.email && !keys.phone && contactId === undefined) {
    throw toolError("BAD_INPUT", "Ask the customer for their email or phone number first.", {
      details: { field: "email" },
    });
  }
}

/**
 * The contact a read or change is for: staff name anyone (also by id), a
 * verified customer only themselves. `contact` is null when nobody matches.
 */
async function contactToRead(identity, args) {
  const keys = keysForAccess(identity, args);
  // An id is not something a customer can prove; only staff may pass one.
  const contactId = identity.trust === "staff" ? cleanId(args.contact_id, "contact_id") : undefined;
  if (identity.trust === "staff") requireKey(keys, contactId);
  const { contact, others } = await resolveContact({ contactId, ...keys });
  if (contact) assertMayAccess(identity, contact);
  const visibleOthers =
    identity.trust === "staff" ? others : others.filter((c) => canSee(identity, c));
  return { contact, others: visibleOthers, keys };
}

/**
 * The contact a note, task or lead is added to: whoever has the email or phone
 * the customer gave. A contact id is taken from staff, or from a verified
 * customer when it is their own record. `visible` says whether the answer may
 * show the contact's details.
 */
async function contactToAnnotate(identity, args) {
  const keys = keysAsGiven(args);
  const askedId = cleanId(args.contact_id, "contact_id");
  const contactId = identity.trust !== "none" ? askedId : undefined;
  requireKey(keys, contactId);
  const { contact, others } = await resolveContact({ contactId, ...keys });
  if (contact && contactId !== undefined && identity.trust !== "staff") {
    assertMayAccess(identity, contact);
  }
  const visible = Boolean(contact) && (identity.trust === "staff" || canSee(identity, contact));
  return { contact, others, keys, visible };
}

module.exports = {
  NOT_VERIFIED,
  identityOf,
  canSee,
  assertMayAccess,
  assertMayAccessLead,
  keysForAccess,
  keysAsGiven,
  requireKey,
  contactToRead,
  contactToAnnotate,
  unverified,
};
