/**
 * Whose Zoho CRM records a tool call may read or change.
 *
 * An email typed in the chat is only a claim. Hay.chat core sends the customer
 * it verified for the conversation (a signed webchat customer, or the sender a
 * channel provider named) with every call as `_meta["chat.hay/customer"]` (see
 * @hay/plugin-sdk/identity); the model cannot set it.
 *
 *  - Reading a record (`zoho_crm_get_customer`), changing its contact details
 *    and opening a deal: staff, or the verified customer whose email or phone
 *    is on the Contact/Lead. Nobody else. A customer's deal starts in the first
 *    stage without an amount.
 *  - Moving a deal to another stage: staff only.
 *  - Capturing a lead, adding a note or creating a follow-up task on the record
 *    with the email/phone the customer gave: anyone, because these only add
 *    records for the team. A caller who is neither staff nor the verified
 *    customer with that email or phone is "blind": the answer is the same
 *    whether or not a record has that email or phone (when none does, a lead is
 *    created for it), and what they write is labelled as unverified chat input.
 */

const { toolError } = require("@hay/plugin-sdk/tool-errors");
const {
  callerIdentity,
  lookupFor,
  ownsRecord,
  sameEmail,
  samePhone,
} = require("@hay/plugin-sdk/identity");
const { cleanEmail, cleanPhone } = require("./format");
const { contactsOf, resolveCustomer } = require("./zoho");

const NOT_VERIFIED =
  "NOT DONE. The customer in this conversation is not verified, so their Zoho CRM record, " +
  "deals and pipeline cannot be read or changed here. Do not look anyone up by an email typed " +
  "in the chat. To pass a sales question to the team, use zoho_crm_create_lead; to record " +
  "something for the team, use zoho_crm_add_note.";

const NOT_THIS_CUSTOMER =
  "NOT DONE. That record is not the verified customer in this conversation. Only their own " +
  "Zoho CRM records can be read or changed. Do not reveal anything about the other record.";

/** The caller core verified, from the MCP handler's `extra`. */
const identityOf = (extra) => callerIdentity(extra);

/** Whether this caller may see the record's details. */
const canSee = (identity, record) => ownsRecord(identity, contactsOf(record));

/** Throws unless the caller is staff or the verified customer on this record. */
function assertMayAccess(identity, record) {
  if (identity.trust === "staff") return;
  if (identity.trust !== "verified") throw toolError("PRECONDITION", NOT_VERIFIED);
  if (!canSee(identity, record)) throw toolError("PRECONDITION", NOT_THIS_CUSTOMER);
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

/**
 * Whether the email/phone given are the caller's own: staff own any, a verified
 * customer only their own (every key given must be theirs), nobody else any.
 */
function ownsKeys(identity, keys) {
  if (identity.trust === "staff") return true;
  if (identity.trust !== "verified" || (!keys.email && !keys.phone)) return false;
  if (keys.email && !sameEmail(keys.email, identity.email)) return false;
  if (keys.phone && !samePhone(keys.phone, identity.phone)) return false;
  return true;
}

const UNVERIFIED_LABEL =
  "[Unverified chat input: written in a chat whose sender was not verified as this contact. " +
  "Check before acting on it.]";

/** Text a blind caller wrote, labelled so the team does not take it as the customer's word. */
const labelUnverified = (text) => `${UNVERIFIED_LABEL}\n\n${text}`;

const hasId = (id) => id !== undefined && id !== null && String(id).trim() !== "";

function requireKey(keys, recordId) {
  if (!keys.email && !keys.phone && !hasId(recordId)) {
    throw toolError("BAD_INPUT", "Ask the customer for their email or phone number first.", {
      details: { field: "email" },
    });
  }
}

/**
 * The record a read or change (contact details, deal, stage) is for: staff
 * name anyone, a verified customer only themselves. `record` is null when
 * nobody matches.
 */
async function customerToChange(identity, args) {
  const keys = keysForAccess(identity, args);
  const recordId = identity.trust === "staff" ? args.record_id : undefined;
  if (identity.trust === "staff") requireKey(keys, recordId);
  const found = await resolveCustomer({ recordId, ...keys });
  if (found.record) assertMayAccess(identity, found.record);
  return { ...found, keys };
}

/**
 * The record a note, task or lead is added to: whoever has the email or phone
 * the customer gave. A record id is taken from staff, or from a verified
 * customer when it is their own record. `visible` says whether the answer may
 * show the record's details; `blind` that the caller is neither staff nor the
 * verified customer with these keys (see the header).
 */
async function customerToAnnotate(identity, args) {
  const keys = keysAsGiven(args);
  const recordId = hasId(args.record_id) && identity.trust !== "none" ? args.record_id : undefined;
  requireKey(keys, recordId);
  const found = await resolveCustomer({ recordId, ...keys });
  if (found.record && recordId !== undefined && identity.trust !== "staff") {
    assertMayAccess(identity, found.record);
  }
  const visible =
    Boolean(found.record) && (identity.trust === "staff" || canSee(identity, found.record));
  const blind = !visible && !ownsKeys(identity, keys);
  return { ...found, keys, visible, blind };
}

module.exports = {
  NOT_VERIFIED,
  identityOf,
  canSee,
  assertMayAccess,
  keysForAccess,
  keysAsGiven,
  requireKey,
  customerToChange,
  customerToAnnotate,
  ownsKeys,
  labelUnverified,
  UNVERIFIED_LABEL,
};
