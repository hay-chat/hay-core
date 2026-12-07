/**
 * Whose Bitrix24 records a tool call may read or change.
 *
 * An email typed in the chat is only a claim. Hay.chat core sends the customer
 * it verified for the conversation (a signed webchat customer, or the sender a
 * channel provider named) with every call as `_meta["chat.hay/customer"]` (see
 * @hay/plugin-sdk/identity); the model cannot set it.
 *
 *  - Reading a contact, changing it, and opening a deal for it: staff, or the
 *    verified customer whose email or phone is on the contact. Nobody else. A
 *    customer's deal gets no amount: what it is worth is the team's call.
 *  - Moving a deal to another stage: staff only.
 *  - Capturing a lead, adding a comment or scheduling a follow-up for the person
 *    the customer named: anyone, because these only add records for the team.
 *    A caller who is neither staff nor the verified customer with that email or
 *    phone is "blind": the answer is the same whether or not a contact or lead
 *    has that email or phone (when none does, a lead is created to hold the
 *    record), it names no record, and what they wrote is labelled as unverified
 *    chat input. Targeting a deal by id needs access to the deal.
 */

const { toolError } = require("@hay/plugin-sdk/tool-errors");
const {
  callerIdentity,
  lookupFor,
  ownsRecord,
  sameEmail,
  samePhone,
} = require("@hay/plugin-sdk/identity");
const { cleanEmail, cleanPhone, cleanId, contactsOf } = require("./format");
const { ENTITY, findIds, getLead, getDeal, dealContactIds, resolveContact } = require("./crm");
const { bitrix } = require("./client");

/** A lead for someone who is only an email or phone so far (title: that email or phone). */
function newLeadFields(keys) {
  return {
    TITLE: keys.email || keys.phone,
    OPENED: "Y",
    SOURCE_DESCRIPTION: "Website chat",
    ...(keys.email ? { EMAIL: [{ VALUE: keys.email, VALUE_TYPE: "WORK" }] } : {}),
    ...(keys.phone ? { PHONE: [{ VALUE: keys.phone, VALUE_TYPE: "WORK" }] } : {}),
  };
}

const NOT_VERIFIED =
  "NOT DONE. The customer in this conversation is not verified, so their Bitrix24 contact and " +
  "deals cannot be read or changed here. Do not look anyone up by an email typed in the chat. " +
  "To pass a sales question to the team use bitrix24_create_lead; to record something use " +
  "bitrix24_add_comment.";

const NOT_THIS_CUSTOMER =
  "NOT DONE. That record is not the verified customer in this conversation. Only their own " +
  "Bitrix24 records can be read or changed. Do not reveal anything about the other record.";

const identityOf = (extra) => callerIdentity(extra);

/** Whether this caller may see a contact or lead (by the emails/phones on it). */
const canSee = (identity, record) => ownsRecord(identity, contactsOf(record));

/** Throws unless the caller is staff or the verified customer on this contact/lead. */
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
  return { email: cleanEmail(keys.email), phone: cleanPhone(keys.phone) };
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

/** The email/phone the customer named, for tools anyone may use. */
function keysAsGiven(args) {
  return { email: cleanEmail(args.email), phone: cleanPhone(args.phone) };
}

function requireKey(keys, id) {
  if (!keys.email && !keys.phone && !id) {
    throw toolError(
      "BAD_INPUT",
      "Ask the customer for their email or phone number (at least 8 digits) first.",
      { details: { field: "email" } },
    );
  }
}

function ambiguous(others) {
  return toolError(
    "BAD_INPUT",
    "More than one Bitrix24 contact has that email/phone. Ask the customer for the other one " +
      "(phone if you used email, or the reverse) to tell them apart, or hand off to the team.",
    { details: { contactIds: others } },
  );
}

/**
 * The contact a change is for: staff name anyone (email, phone or contact_id),
 * a verified customer only themselves. Throws when nobody or several match.
 */
async function contactToChange(identity, args) {
  const keys = keysForAccess(identity, args);
  const contactId = identity.trust === "staff" ? cleanId(args.contact_id) : undefined;
  requireKey(keys, contactId);
  const { contact, others } = await resolveContact({ contactId, ...keys });
  if (others.length) throw ambiguous(others);
  if (!contact) {
    throw toolError(
      "NOT_FOUND",
      "No Bitrix24 contact has that email/phone. If they are a new prospect, capture them with " +
        "bitrix24_create_lead.",
    );
  }
  assertMayAccess(identity, contact);
  return contact;
}

/** Throws unless the caller is staff or a verified customer linked to the deal. */
async function assertDealAccess(identity, deal) {
  if (identity.trust === "staff") return;
  if (identity.trust !== "verified") throw toolError("PRECONDITION", NOT_VERIFIED);
  const keys = { email: cleanEmail(identity.email), phone: cleanPhone(identity.phone) };
  if (!keys.email && !keys.phone) throw toolError("PRECONDITION", NOT_THIS_CUSTOMER);
  const { contactIds } = await findIds(keys);
  const linked = dealContactIds(deal);
  if (!contactIds.some((id) => linked.includes(id))) {
    throw toolError("PRECONDITION", NOT_THIS_CUSTOMER);
  }
}

/**
 * Where a comment or follow-up goes: a deal by id (needs access to it), else
 * the contact with the given email/phone, else their most recent open lead.
 * For a blind caller (see the header) a lead is created when there is neither,
 * the first contact is taken when several match, and the record is never
 * named. Returns `{ entityTypeId, id, kind, label, visible, blind }`; `visible`
 * says whether the answer may name the record.
 */
async function annotationTarget(identity, args) {
  const dealId = cleanId(args.deal_id);
  if (dealId) {
    if (identity.trust === "none") throw toolError("PRECONDITION", NOT_VERIFIED);
    const deal = await getDeal(dealId);
    await assertDealAccess(identity, deal);
    return {
      entityTypeId: ENTITY.DEAL,
      id: dealId,
      kind: "deal",
      label: deal.title || `deal #${dealId}`,
      visible: true,
    };
  }

  const keys = keysAsGiven(args);
  requireKey(keys);
  const blind = !ownsKeys(identity, keys);
  /** The record found, named only for staff or the verified customer on it. */
  const target = (entityTypeId, id, kind, record) => {
    const visible = !blind && canSee(identity, record);
    return {
      entityTypeId,
      id,
      kind,
      label: visible ? `${kind} #${id}` : "their record",
      visible,
      blind,
    };
  };
  const { contactIds, leadIds } = await findIds(keys);
  if (contactIds.length > 1 && !blind) throw ambiguous(contactIds.slice(0, 10));
  if (contactIds.length) {
    const { contact } = await resolveContact({ contactId: contactIds[0] });
    return target(ENTITY.CONTACT, contactIds[0], "contact", contact);
  }
  // No contact: the newest lead that is still open.
  for (const leadId of [...leadIds].sort((a, b) => b - a)) {
    const lead = await getLead(leadId);
    if (lead.STATUS_SEMANTIC_ID === "S" || lead.STATUS_SEMANTIC_ID === "F") continue;
    return target(ENTITY.LEAD, leadId, "lead", lead);
  }
  if (blind) {
    // Nobody has it: a lead holds the record, so the answer does not say whether anyone did.
    const leadId = Number((await bitrix("crm.lead.add", { fields: newLeadFields(keys) })).result);
    return target(ENTITY.LEAD, leadId, "lead", null);
  }
  throw toolError(
    "NOT_FOUND",
    "No Bitrix24 contact or open lead has that email/phone. Capture the person first with " +
      "bitrix24_create_lead (its message is saved on the lead).",
  );
}

module.exports = {
  NOT_VERIFIED,
  NOT_THIS_CUSTOMER,
  identityOf,
  canSee,
  assertMayAccess,
  assertDealAccess,
  keysForAccess,
  keysAsGiven,
  requireKey,
  contactToChange,
  annotationTarget,
  ownsKeys,
  labelUnverified,
  UNVERIFIED_LABEL,
  newLeadFields,
};
