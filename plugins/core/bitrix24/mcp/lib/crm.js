/**
 * Bitrix24 CRM lookups shared by the tools. Each function is one step the
 * tools compose; none is a tool on its own.
 *
 * Docs:
 *  - crm.duplicate.findbycomm  https://apidocs.bitrix24.com/api-reference/crm/duplicates/crm-duplicate-find-by-comm.html
 *  - crm.contact.get           https://apidocs.bitrix24.com/api-reference/crm/contacts/crm-contact-get.html
 *  - crm.lead.get              https://apidocs.bitrix24.com/api-reference/crm/leads/crm-lead-get.html
 *  - crm.item.get/list         https://apidocs.bitrix24.com/api-reference/crm/universal/crm-item-list.html
 *  - crm.category.list         https://apidocs.bitrix24.com/api-reference/crm/universal/category/crm-category-list.html
 *  - crm.status.list           https://apidocs.bitrix24.com/api-reference/crm/status/crm-status-list.html
 */

const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { bitrix } = require("./client");
const { fold } = require("./format");

/** CRM object type ids (https://apidocs.bitrix24.com/api-reference/crm/data-types.html). */
const ENTITY = { LEAD: 1, DEAL: 2, CONTACT: 3, COMPANY: 4 };

/** Most records fetched per lookup; more than this is ambiguous anyway. */
const MAX_RECORDS = 5;

/**
 * Ids of contacts and leads whose email or phone matches. One findbycomm call
 * per communication type given; ids are merged and de-duplicated.
 */
async function findIds({ email, phone }) {
  const calls = [];
  if (email) calls.push(["EMAIL", email]);
  if (phone) calls.push(["PHONE", phone]);
  const replies = await Promise.all(
    calls.map(([type, value]) =>
      bitrix("crm.duplicate.findbycomm", { type, values: [value] }).then((r) => r.result),
    ),
  );
  const contacts = new Set();
  const leads = new Set();
  for (const result of replies) {
    // Nothing found comes back as [] instead of {}.
    if (!result || Array.isArray(result)) continue;
    for (const id of result.CONTACT || []) contacts.add(Number(id));
    for (const id of result.LEAD || []) leads.add(Number(id));
  }
  return { contactIds: [...contacts], leadIds: [...leads] };
}

const getContact = async (id) => (await bitrix("crm.contact.get", { id })).result;
const getLead = async (id) => (await bitrix("crm.lead.get", { id })).result;

/** Contact and lead records for an email/phone (at most MAX_RECORDS of each). */
async function findPeople({ email, phone }) {
  const { contactIds, leadIds } = await findIds({ email, phone });
  const [contacts, leads] = await Promise.all([
    Promise.all(contactIds.slice(0, MAX_RECORDS).map(getContact)),
    Promise.all(leadIds.slice(0, MAX_RECORDS).map(getLead)),
  ]);
  return { contacts, leads, moreContacts: contactIds.length > MAX_RECORDS };
}

/**
 * The one contact a change or note is for. `contactId` (staff, or already
 * checked by the caller) wins; otherwise the single contact matching the
 * email/phone. `contact` is null when none matches; `others` lists ids when
 * several do (the caller must ask which one).
 */
async function resolveContact({ contactId, email, phone }) {
  if (contactId) return { contact: await getContact(contactId), others: [] };
  const { contactIds } = await findIds({ email, phone });
  if (contactIds.length > 1) return { contact: null, others: contactIds.slice(0, 10) };
  if (contactIds.length === 0) return { contact: null, others: [] };
  return { contact: await getContact(contactIds[0]), others: [] };
}

const getDeal = async (id) =>
  (await bitrix("crm.item.get", { entityTypeId: ENTITY.DEAL, id })).result.item;

const DEAL_SELECT = [
  "id",
  "title",
  "stageId",
  "categoryId",
  "stageSemanticId",
  "closed",
  "opportunity",
  "currencyId",
  "contactId",
  "contactIds",
  "createdTime",
];

/** Deals whose (primary) contact is `contactId`, newest first. */
async function dealsOfContact(contactId, { openOnly = false } = {}) {
  const filter = { contactId };
  if (openOnly) filter.stageSemanticId = "P";
  const reply = await bitrix("crm.item.list", {
    entityTypeId: ENTITY.DEAL,
    select: DEAL_SELECT,
    filter,
    order: { id: "DESC" },
  });
  return { items: reply.result?.items || [], total: Number(reply.total ?? 0) };
}

/** Contact ids linked to a deal. */
function dealContactIds(deal) {
  const ids = new Set((deal.contactIds || []).map(Number));
  if (deal.contactId) ids.add(Number(deal.contactId));
  return [...ids].filter((id) => id > 0);
}

/** Deal pipelines: `[{ id, name, isDefault }]`. */
async function listPipelines() {
  const reply = await bitrix("crm.category.list", { entityTypeId: ENTITY.DEAL });
  return (reply.result?.categories || []).map((c) => ({
    id: Number(c.id),
    name: c.name,
    isDefault: c.isDefault === "Y",
  }));
}

/** Stages of a deal pipeline in board order: `[{ id, name, semantics }]`. */
async function listStages(pipelineId) {
  const entityId = Number(pipelineId) > 0 ? `DEAL_STAGE_${pipelineId}` : "DEAL_STAGE";
  const reply = await bitrix("crm.status.list", {
    order: { SORT: "ASC" },
    filter: { ENTITY_ID: entityId },
  });
  return (reply.result || []).map((s) => ({
    id: s.STATUS_ID,
    name: s.NAME,
    // process | success | failure | apology
    semantics: s.EXTRA?.SEMANTICS || (s.SEMANTICS === "S" ? "success" : s.SEMANTICS === "F" ? "failure" : "process"),
  }));
}

/** Stage id → name for a pipeline. */
async function stageNames(pipelineId) {
  return Object.fromEntries((await listStages(pipelineId)).map((s) => [s.id, s.name]));
}

/**
 * Pick one entry by id or name, leniently (case, accents, partial name).
 * Throws BAD_INPUT with the candidates when nothing or several match.
 */
function pickByName(entries, wanted, what) {
  const target = fold(wanted);
  const exact = entries.filter((e) => fold(e.id) === target || fold(e.name) === target);
  if (exact.length === 1) return exact[0];
  const partial = entries.filter((e) => fold(e.name).includes(target));
  if (exact.length === 0 && partial.length === 1) return partial[0];
  const options = entries.map((e) => e.name).join(", ");
  throw toolError(
    "BAD_INPUT",
    (exact.length > 1 || partial.length > 1
      ? `"${wanted}" matches more than one ${what}.`
      : `No ${what} called "${wanted}".`) + ` Options: ${options}. Ask which one.`,
    { details: { options: entries } },
  );
}

module.exports = {
  ENTITY,
  findIds,
  findPeople,
  getContact,
  getLead,
  resolveContact,
  getDeal,
  dealsOfContact,
  dealContactIds,
  listPipelines,
  listStages,
  stageNames,
  pickByName,
};
