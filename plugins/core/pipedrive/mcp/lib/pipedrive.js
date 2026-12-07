/**
 * Pipedrive lookups shared by the tools: people by email or phone, their
 * organization, deals, leads, activities and notes, pipelines and stages, and
 * the shapes the agent reads.
 *
 * Endpoints (checked against developers.pipedrive.com OpenAPI v1 and v2, Dec 2026):
 *   GET  /api/v2/persons/search, /api/v2/persons/{id}, POST /api/v2/persons, PATCH /api/v2/persons/{id}
 *   GET  /api/v2/organizations/search, /api/v2/organizations/{id}, POST /api/v2/organizations
 *   GET  /api/v2/deals, /api/v2/deals/{id}, POST /api/v2/deals, PATCH /api/v2/deals/{id}
 *   GET  /api/v2/pipelines, /api/v2/stages
 *   GET  /api/v2/activities, POST /api/v2/activities, GET /api/v1/activityTypes
 *   GET  /api/v1/notes, POST /api/v1/notes           (no v2 yet)
 *   GET  /api/v1/leads, /api/v1/leads/{id}, POST /api/v1/leads   (no v2 yet)
 */

const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { sameEmail, samePhone, digits } = require("@hay/plugin-sdk/identity");
const { pdGet, pdPost } = require("./client");
const { norm, compact, money, excerpt } = require("./format");

const REFS_TTL_MS = 5 * 60 * 1000;

// ─────────────────────────────── people ───────────────────────────────

/** Email and phone strings of a person (search items carry strings, details carry objects). */
function contactsOf(person) {
  const values = (list) =>
    (Array.isArray(list) ? list : [])
      .map((entry) => (typeof entry === "string" ? entry : entry?.value))
      .filter((value) => typeof value === "string" && value.trim());
  return { emails: values(person?.emails), phones: values(person?.phones) };
}

async function searchPersons(term, { field, exact }) {
  const res = await pdGet("/api/v2/persons/search", {
    term,
    fields: field,
    exact_match: exact ? "true" : undefined,
    limit: 10,
  });
  return (res?.data?.items || []).map((entry) => entry.item).filter(Boolean);
}

/**
 * People whose email or phone is exactly the one given. Email is searched with
 * `exact_match`; a phone is searched as typed, then as bare digits, and kept
 * only when its last 8 digits match (stored formats vary: "+55 11 98765-4321").
 * TODO(verify): how Pipedrive's phone search treats formatting, on a live account.
 */
async function findPersons({ email, phone }) {
  if (email) {
    const items = await searchPersons(email, { field: "email", exact: true });
    const matches = items.filter((p) => contactsOf(p).emails.some((e) => sameEmail(e, email)));
    if (matches.length) return matches;
  }
  if (phone) {
    const keep = (items) =>
      items.filter((p) => contactsOf(p).phones.some((value) => samePhone(value, phone)));
    let matches = keep(await searchPersons(phone, { field: "phone", exact: false }));
    const bare = digits(phone);
    if (!matches.length && bare !== phone) {
      matches = keep(await searchPersons(bare, { field: "phone", exact: false }));
    }
    return matches;
  }
  return [];
}

async function getPerson(id) {
  try {
    const res = await pdGet(`/api/v2/persons/${encodeURIComponent(id)}`);
    if (!res?.data || res.data.is_deleted) throw notFound("person", id);
    return res.data;
  } catch (err) {
    if (err.notFound) throw notFound("person", id);
    throw err;
  }
}

function notFound(kind, id) {
  return toolError("NOT_FOUND", `No Pipedrive ${kind} has the id ${id}.`, {
    details: { [`${kind}_id`]: id },
  });
}

/**
 * The person a call is about: by id, else the first exact email/phone match.
 * `others` are the further matches (duplicates sharing that email or phone).
 * @returns {Promise<{ person: object | null, others: object[] }>}
 */
async function resolvePerson({ personId, email, phone }) {
  if (personId !== undefined && personId !== null && personId !== "") {
    return { person: await getPerson(personId), others: [] };
  }
  const matches = await findPersons({ email, phone });
  if (!matches.length) return { person: null, others: [] };
  return { person: await getPerson(matches[0].id), others: matches.slice(1) };
}

function shapePerson(person) {
  const { emails, phones } = contactsOf(person);
  return compact({
    id: person.id,
    name: person.name,
    emails,
    phones,
    organizationId: person.org_id ?? person.organization?.id,
    ownerId: person.owner_id ?? person.owner?.id,
  });
}

// ─────────────────────────── organizations ───────────────────────────

async function getOrganization(id) {
  const res = await pdGet(`/api/v2/organizations/${encodeURIComponent(id)}`);
  return res?.data || null;
}

function shapeOrganization(org) {
  if (!org) return undefined;
  const address = typeof org.address === "string" ? org.address : org.address?.value;
  return compact({ id: org.id, name: org.name, address, website: org.website });
}

/** The organization with exactly this name, or a new one. */
async function findOrCreateOrganization(name) {
  const res = await pdGet("/api/v2/organizations/search", {
    term: name,
    fields: "name",
    exact_match: "true",
    limit: 5,
  });
  const items = (res?.data?.items || []).map((entry) => entry.item).filter(Boolean);
  const existing = items.find((org) => norm(org.name) === norm(name));
  if (existing) return { organization: existing, created: false };
  const created = await pdPost("/api/v2/organizations", { name });
  return { organization: created.data, created: true };
}

// ────────────────────────── pipelines & stages ──────────────────────────

let refsCache = null;

/** Pipelines and stages, cached for five minutes (deals only carry their ids). */
async function pipelineRefs() {
  if (refsCache && refsCache.expires > Date.now()) return refsCache.value;
  const [pipelines, stages] = await Promise.all([
    pdGet("/api/v2/pipelines", { limit: 500 }),
    pdGet("/api/v2/stages", { limit: 500 }),
  ]);
  const live = (list) => (list?.data || []).filter((item) => !item.is_deleted);
  const value = {
    pipelines: live(pipelines).sort((a, b) => a.order_nr - b.order_nr),
    stages: live(stages).sort((a, b) => a.order_nr - b.order_nr),
  };
  value.pipelineById = new Map(value.pipelines.map((p) => [p.id, p]));
  value.stageById = new Map(value.stages.map((s) => [s.id, s]));
  refsCache = { value, expires: Date.now() + REFS_TTL_MS };
  return value;
}

/** Test hook: forget cached pipelines and stages. */
function resetCaches() {
  refsCache = null;
}

// ─────────────────────────────── deals ───────────────────────────────

async function listDeals(personId, statuses = ["open"]) {
  const res = await pdGet("/api/v2/deals", {
    person_id: personId,
    status: statuses,
    sort_by: "update_time",
    sort_direction: "desc",
    limit: 20,
  });
  return res?.data || [];
}

async function getDeal(id) {
  try {
    const res = await pdGet(`/api/v2/deals/${encodeURIComponent(id)}`);
    if (!res?.data || res.data.is_deleted) throw notFound("deal", id);
    return res.data;
  } catch (err) {
    if (err.notFound) throw notFound("deal", id);
    throw err;
  }
}

function shapeDeal(deal, refs) {
  return compact({
    id: deal.id,
    title: deal.title,
    status: deal.status,
    stage: refs?.stageById.get(deal.stage_id)?.name,
    pipeline: refs?.pipelineById.get(deal.pipeline_id)?.name,
    value: money(deal.value, deal.currency),
    expectedCloseDate: deal.expected_close_date,
    updatedAt: deal.update_time,
  });
}

// ─────────────────────────── leads, activities, notes ───────────────────────────

async function listLeads(personId) {
  const res = await pdGet("/api/v1/leads", { person_id: personId, limit: 20 });
  return (res?.data || []).filter((lead) => !lead.is_archived);
}

function shapeLead(lead) {
  return compact({
    id: lead.id,
    title: lead.title,
    value: lead.value ? money(lead.value.amount, lead.value.currency) : undefined,
    addedAt: lead.add_time,
  });
}

async function listOpenActivities(personId) {
  const res = await pdGet("/api/v2/activities", {
    person_id: personId,
    done: "false",
    sort_by: "due_date",
    sort_direction: "asc",
    limit: 5,
  });
  return (res?.data || []).map((a) =>
    compact({
      id: a.id,
      subject: a.subject,
      type: a.type,
      dueDate: a.due_date,
      dueTimeUtc: a.due_time ? String(a.due_time).slice(0, 5) : undefined,
      dealId: a.deal_id,
    }),
  );
}

async function listRecentNotes(personId) {
  const res = await pdGet("/api/v1/notes", {
    person_id: personId,
    limit: 3,
    sort: "add_time DESC",
  });
  return (res?.data || []).map((n) =>
    compact({ addedAt: n.add_time, dealId: n.deal_id, text: excerpt(n.content) }),
  );
}

async function activityTypes() {
  const res = await pdGet("/api/v1/activityTypes");
  return (res?.data || []).filter((t) => t.active_flag !== false);
}

module.exports = {
  contactsOf,
  findPersons,
  getPerson,
  resolvePerson,
  shapePerson,
  getOrganization,
  shapeOrganization,
  findOrCreateOrganization,
  pipelineRefs,
  resetCaches,
  listDeals,
  getDeal,
  shapeDeal,
  listLeads,
  shapeLead,
  listOpenActivities,
  listRecentNotes,
  activityTypes,
};
