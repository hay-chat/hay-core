/**
 * Kommo lookups shared by the tools: contacts by email or phone, their leads,
 * pipelines and stages, and the shapes the agent reads.
 *
 * Endpoints (checked against developers.kommo.com API reference, Dec 2026):
 *   GET   /api/v4/account                         workspace (currency)
 *   GET   /api/v4/contacts?query=&with=leads      search by any field value
 *   GET   /api/v4/contacts/{id}?with=leads, POST /api/v4/contacts
 *   GET   /api/v4/leads?filter[id][]=&with=contacts, GET /api/v4/leads/{id}?with=contacts
 *   POST  /api/v4/leads, PATCH /api/v4/leads/{id}
 *   GET   /api/v4/leads/pipelines                 pipelines with _embedded.statuses
 *   POST  /api/v4/{leads|contacts}/notes          note_type "common", params.text
 *   POST  /api/v4/tasks
 *
 * Stage facts (https://developers.kommo.com/reference/leads-pipelines-and-stages):
 * every pipeline has the system stages Closed – Won (id 142) and Closed – Lost
 * (id 143), and optionally Incoming leads (type 1).
 *
 * Email and phone live in the contact's `custom_fields_values` under the system
 * field codes EMAIL and PHONE (multitext, enum codes WORK / MOB / PRIV / …).
 */

const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { sameEmail, samePhone, digits, phoneKey } = require("@hay/plugin-sdk/identity");
const { kommoGet, kommoPost } = require("./client");
const { compact, isoFromUnix } = require("./format");

const REFS_TTL_MS = 5 * 60 * 1000;
const WON_STATUS_ID = 142;
const LOST_STATUS_ID = 143;
const INCOMING_STAGE_TYPE = 1;

// ─────────────────────────────── contacts ───────────────────────────────

/** Values of one system multitext field (EMAIL, PHONE) of a contact. */
function fieldValues(contact, code) {
  return (contact?.custom_fields_values || [])
    .filter((field) => field?.field_code === code)
    .flatMap((field) => field.values || [])
    .map((entry) => entry?.value)
    .filter((value) => typeof value === "string" && value.trim());
}

/** Email and phone strings of a contact. */
function contactsOf(contact) {
  return { emails: fieldValues(contact, "EMAIL"), phones: fieldValues(contact, "PHONE") };
}

async function searchContacts(term) {
  const res = await kommoGet("/api/v4/contacts", { query: term, limit: 10, with: "leads" });
  return (res?._embedded?.contacts || []).filter((c) => !c.is_deleted);
}

/**
 * Contacts whose email or phone is exactly the one given. Kommo's `query`
 * searches every field value; results are kept only when an EMAIL equals the
 * email, or a PHONE shares the last 8 digits with the phone. A phone is
 * searched as typed, then as bare digits, then by its last 8 digits (stored
 * formats vary: "+55 11 98765-4321").
 * TODO(verify): how Kommo's query matches differently formatted phones, on a live account.
 */
async function findContacts({ email, phone }) {
  if (email) {
    const items = await searchContacts(email);
    const matches = items.filter((c) => contactsOf(c).emails.some((e) => sameEmail(e, email)));
    if (matches.length) return matches;
  }
  if (phone) {
    const keep = (items) =>
      items.filter((c) => contactsOf(c).phones.some((value) => samePhone(value, phone)));
    const terms = [...new Set([phone, digits(phone), phoneKey(phone)])];
    for (const term of terms) {
      const matches = keep(await searchContacts(term));
      if (matches.length) return matches;
    }
  }
  return [];
}

function notFound(kind, id) {
  return toolError("NOT_FOUND", `No Kommo ${kind} has the id ${id}.`, {
    details: { [`${kind}_id`]: id },
  });
}

async function getContact(id) {
  let res;
  try {
    res = await kommoGet(`/api/v4/contacts/${encodeURIComponent(id)}`, { with: "leads" });
  } catch (err) {
    if (err.notFound) throw notFound("contact", id);
    throw err;
  }
  if (!res || res.is_deleted) throw notFound("contact", id);
  return res;
}

/**
 * The contact a call is about: by id, else the first exact email/phone match.
 * `others` are the further matches (duplicates sharing that email or phone).
 * @returns {Promise<{ contact: object | null, others: object[] }>}
 */
async function resolveContact({ contactId, email, phone }) {
  if (contactId !== undefined) return { contact: await getContact(contactId), others: [] };
  const matches = await findContacts({ email, phone });
  if (!matches.length) return { contact: null, others: [] };
  return { contact: matches[0], others: matches.slice(1) };
}

function shapeContact(contact) {
  const { emails, phones } = contactsOf(contact);
  return compact({
    id: contact.id,
    name: contact.name,
    emails,
    phones,
    responsibleUserId: contact.responsible_user_id,
    companyId: contact._embedded?.companies?.[0]?.id,
    updatedAt: isoFromUnix(contact.updated_at),
  });
}

/** POST /api/v4/contacts with the system EMAIL / PHONE fields; returns the new id. */
async function createContact({ name, email, phone }) {
  const fields = [];
  if (email) fields.push({ field_code: "EMAIL", values: [{ value: email, enum_code: "WORK" }] });
  if (phone) fields.push({ field_code: "PHONE", values: [{ value: phone, enum_code: "WORK" }] });
  const res = await kommoPost("/api/v4/contacts", [
    { name, ...(fields.length ? { custom_fields_values: fields } : {}) },
  ]);
  const id = res?._embedded?.contacts?.[0]?.id;
  if (!id) {
    throw toolError(
      "OUTCOME_UNKNOWN",
      "Kommo did not return the new contact. Check Kommo before trying again.",
    );
  }
  return { id, name, responsible_user_id: undefined, custom_fields_values: fields };
}

// ─────────────────────────────── leads ───────────────────────────────

const leadIdsOf = (contact) => (contact?._embedded?.leads || []).map((lead) => lead.id);

/** Leads by id (with their contacts), newest first. */
async function getLeads(ids) {
  if (!ids.length) return [];
  const res = await kommoGet("/api/v4/leads", {
    "filter[id][]": ids.slice(0, 50),
    limit: 50,
    with: "contacts",
    "order[updated_at]": "desc",
  });
  return (res?._embedded?.leads || []).filter((lead) => !lead.is_deleted);
}

async function getLead(id) {
  let res;
  try {
    res = await kommoGet(`/api/v4/leads/${encodeURIComponent(id)}`, { with: "contacts" });
  } catch (err) {
    if (err.notFound) throw notFound("lead", id);
    throw err;
  }
  if (!res || res.is_deleted) throw notFound("lead", id);
  return res;
}

const leadContactIds = (lead) => (lead?._embedded?.contacts || []).map((c) => c.id);

function leadStatus(lead) {
  if (lead.status_id === WON_STATUS_ID) return "won";
  if (lead.status_id === LOST_STATUS_ID) return "lost";
  return "open";
}

function shapeLead(lead, refs) {
  const pipeline = refs?.pipelineById.get(lead.pipeline_id);
  const stage = pipeline?.stages.find((s) => s.id === lead.status_id);
  return compact({
    id: lead.id,
    name: lead.name,
    status: leadStatus(lead),
    pipeline: pipeline?.name,
    stage: stage?.name,
    value: lead.price ? `${lead.price}${refs?.currency ? ` ${refs.currency}` : ""}` : undefined,
    responsibleUserId: lead.responsible_user_id,
    updatedAt: isoFromUnix(lead.updated_at),
    closedAt: isoFromUnix(lead.closed_at),
  });
}

// ────────────────────────── pipelines & account ──────────────────────────

let refsCache = null;

/** Pipelines with their stages, and the account currency; cached five minutes. */
async function accountRefs() {
  if (refsCache && refsCache.expires > Date.now()) return refsCache.value;
  const [pipelines, account] = await Promise.all([
    kommoGet("/api/v4/leads/pipelines"),
    kommoGet("/api/v4/account"),
  ]);
  const list = (pipelines?._embedded?.pipelines || [])
    .map((p) => ({
      id: p.id,
      name: p.name,
      isMain: Boolean(p.is_main),
      isArchived: Boolean(p.is_archive),
      sort: p.sort ?? 0,
      stages: (p._embedded?.statuses || [])
        .map((s) => ({ id: s.id, name: s.name, sort: s.sort ?? 0, type: s.type }))
        .sort((a, b) => a.sort - b.sort),
    }))
    .sort((a, b) => Number(b.isMain) - Number(a.isMain) || a.sort - b.sort);
  const value = {
    pipelines: list,
    pipelineById: new Map(list.map((p) => [p.id, p])),
    currency: typeof account?.currency === "string" ? account.currency : undefined,
  };
  refsCache = { value, expires: Date.now() + REFS_TTL_MS };
  return value;
}

/** Test hook: forget cached pipelines and account details. */
function resetCaches() {
  refsCache = null;
}

/** Stages a lead can be put in by the agent: not Incoming leads, not won / lost. */
const workingStages = (pipeline) =>
  pipeline.stages.filter(
    (s) => s.type !== INCOMING_STAGE_TYPE && s.id !== WON_STATUS_ID && s.id !== LOST_STATUS_ID,
  );

// ─────────────────────────────── notes ───────────────────────────────

/** A common (text) note on a lead or contact; returns the note id. */
async function addNote(entityType, entityId, text) {
  const res = await kommoPost(`/api/v4/${entityType}/notes`, [
    { entity_id: entityId, note_type: "common", params: { text } },
  ]);
  return res?._embedded?.notes?.[0]?.id;
}

module.exports = {
  WON_STATUS_ID,
  LOST_STATUS_ID,
  contactsOf,
  findContacts,
  getContact,
  resolveContact,
  shapeContact,
  createContact,
  leadIdsOf,
  getLeads,
  getLead,
  leadContactIds,
  leadStatus,
  shapeLead,
  accountRefs,
  resetCaches,
  workingStages,
  addNote,
};
