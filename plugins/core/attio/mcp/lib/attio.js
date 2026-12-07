/**
 * Attio lookups shared by the tools: people by email or phone, companies by
 * domain, deals of a person, deal stages, lists and their statuses, the
 * workspace member new deals belong to, and the shapes the agent reads.
 *
 * Endpoints (checked against docs.attio.com REST API v2, Dec 2026):
 *   POST /v2/objects/{people|companies|deals}/records/query   filter by attribute
 *   GET  /v2/objects/{object}/records/{record_id}
 *   POST /v2/objects/{object}/records                         create
 *   PUT  /v2/objects/{object}/records?matching_attribute=…    assert (upsert)
 *   PATCH /v2/objects/{object}/records/{record_id}            update, appends multiselect values
 *   GET  /v2/objects/deals/attributes/stage/statuses
 *   GET  /v2/objects/people/records/{record_id}/entries       lists a record is on
 *   GET  /v2/lists, GET /v2/lists/{list}/attributes, …/attributes/{attr}/statuses
 *   PUT  /v2/lists/{list}/entries                             assert entry by parent record
 *   POST /v2/notes, POST /v2/tasks, GET /v2/self
 *
 * Record values come back as arrays of value objects per attribute slug
 * (https://docs.attio.com/rest-api/attribute-types/attribute-types).
 */

const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { sameEmail, samePhone, phoneKey } = require("@hay/plugin-sdk/identity");
const { attioGet, attioPost, attioPut } = require("./client");
const { norm, compact, money, matchByName } = require("./format");

const REFS_TTL_MS = 5 * 60 * 1000;

// ─────────────────────────────── values ───────────────────────────────

const valuesOf = (record, slug) => {
  const list = record?.values?.[slug];
  return Array.isArray(list) ? list : [];
};
const firstOf = (record, slug) => valuesOf(record, slug)[0];
const idOf = (record) => record?.id?.record_id;
const refIds = (record, slug) =>
  valuesOf(record, slug)
    .map((v) => v.target_record_id)
    .filter(Boolean);

/** Email and phone strings of a person record. */
function contactsOf(person) {
  return {
    emails: valuesOf(person, "email_addresses")
      .map((v) => v.email_address || v.original_email_address)
      .filter(Boolean),
    phones: valuesOf(person, "phone_numbers")
      .map((v) => v.original_phone_number || v.phone_number || v.normalized_phone_number)
      .filter(Boolean),
  };
}

const personName = (person) => {
  const name = firstOf(person, "name");
  return name?.full_name || [name?.first_name, name?.last_name].filter(Boolean).join(" ") || "";
};
const textValue = (record, slug) => firstOf(record, slug)?.value;

// ─────────────────────────────── records ───────────────────────────────

async function queryRecords(object, filter, limit = 10) {
  const res = await attioPost(`/v2/objects/${object}/records/query`, { filter, limit });
  return res?.data || [];
}

function notFound(kind, id) {
  return toolError("NOT_FOUND", `No Attio ${kind} has the id ${id}.`, {
    details: { [`${kind}_id`]: id },
  });
}

async function getRecord(object, id, kind) {
  try {
    const res = await attioGet(`/v2/objects/${object}/records/${encodeURIComponent(id)}`);
    if (!res?.data) throw notFound(kind, id);
    return res.data;
  } catch (err) {
    if (err.notFound) throw deactivated(err, object) || notFound(kind, id);
    throw err;
  }
}

/** A 404 for the deals object itself means Deals is not activated in the workspace. */
function deactivated(err, object) {
  // Attio: 'Object with slug/ID "deals" not found.'
  if (object !== "deals" || !/object with slug\/id "deals"/i.test(err.message)) return null;
  return toolError(
    "PRECONDITION",
    "The Deals object is not activated in this Attio workspace. A workspace admin can turn it " +
      "on in Attio's object settings; until then, use attio_add_to_list or attio_add_note.",
  );
}

// ─────────────────────────────── people ───────────────────────────────

/**
 * People whose email or phone is exactly the one given. Email is matched with
 * Attio's normalized `email_address`; a phone is matched on its last 8 digits
 * (`$ends_with` on the normalized number), then checked locally, because
 * customers rarely type the E.164 form Attio stores.
 */
async function findPersons({ email, phone }) {
  if (email) {
    const items = await queryRecords("people", { email_addresses: email });
    const matches = items.filter((p) => contactsOf(p).emails.some((e) => sameEmail(e, email)));
    if (matches.length) return matches;
  }
  if (phone) {
    const key = phoneKey(phone);
    if (key.length !== 8) return [];
    const items = await queryRecords("people", {
      phone_numbers: { phone_number: { $ends_with: key } },
    });
    return items.filter((p) => contactsOf(p).phones.some((value) => samePhone(value, phone)));
  }
  return [];
}

const getPerson = (id) => getRecord("people", id, "person");

/**
 * The person a call is about: by record id, else the first exact email/phone
 * match. `others` are further matches (people sharing that phone).
 * @returns {Promise<{ person: object | null, others: object[] }>}
 */
async function resolvePerson({ recordId, email, phone }) {
  if (recordId) return { person: await getPerson(recordId), others: [] };
  const matches = await findPersons({ email, phone });
  if (!matches.length) return { person: null, others: [] };
  return { person: matches[0], others: matches.slice(1) };
}

function shapePerson(person) {
  const { emails, phones } = contactsOf(person);
  return compact({
    id: idOf(person),
    name: personName(person) || undefined,
    emails,
    phones,
    jobTitle: textValue(person, "job_title"),
    companyId: refIds(person, "company")[0],
    url: person.web_url,
  });
}

/**
 * Create a person. With an email it is an assert on `email_addresses`, so a
 * person someone created a moment ago is matched instead of duplicated.
 */
async function createPerson({ name, email, phone }) {
  const values = {
    ...(name ? { name } : {}),
    ...(email ? { email_addresses: [email] } : {}),
    ...(phone ? { phone_numbers: [phone] } : {}),
  };
  const res = email
    ? await attioPut(
        "/v2/objects/people/records",
        { data: { values } },
        {
          matching_attribute: "email_addresses",
        },
      )
    : await attioPost("/v2/objects/people/records", { data: { values } });
  return res.data;
}

// ─────────────────────────────── companies ───────────────────────────────

/** Email domains of free mail providers: never a customer's company. */
const FREE_MAIL = new Set([
  "gmail.com",
  "googlemail.com",
  "outlook.com",
  "hotmail.com",
  "live.com",
  "msn.com",
  "yahoo.com",
  "yahoo.com.br",
  "icloud.com",
  "me.com",
  "aol.com",
  "proton.me",
  "protonmail.com",
  "gmx.com",
  "gmx.de",
  "web.de",
  "uol.com.br",
  "bol.com.br",
  "terra.com.br",
  "ig.com.br",
]);
const isFreeMailDomain = (domain) => FREE_MAIL.has(domain);

const getCompany = (id) => getRecord("companies", id, "company");

function shapeCompany(company) {
  if (!company) return undefined;
  return compact({
    id: idOf(company),
    name: textValue(company, "name"),
    domains: valuesOf(company, "domains")
      .map((v) => v.domain)
      .filter(Boolean),
    url: company.web_url,
  });
}

/** The company with this domain, or a new one (assert on `domains`). */
async function findOrCreateCompany(domain, name) {
  const items = await queryRecords("companies", { domains: domain }, 5);
  const existing = items.find((c) =>
    valuesOf(c, "domains").some((v) => v.domain === domain || v.root_domain === domain),
  );
  if (existing) return { company: existing, created: false };
  const res = await attioPut(
    "/v2/objects/companies/records",
    { data: { values: { domains: [domain], name: name || domain } } },
    { matching_attribute: "domains" },
  );
  return { company: res.data, created: true };
}

// ─────────────────────────────── deals ───────────────────────────────

let stagesCache = null;

/** Deal stages (statuses of `deals.stage`) in board order, cached for five minutes. */
async function dealStages() {
  if (stagesCache && stagesCache.expires > Date.now()) return stagesCache.value;
  let res;
  try {
    res = await attioGet("/v2/objects/deals/attributes/stage/statuses");
  } catch (err) {
    if (err.notFound) throw deactivated(err, "deals") || err;
    throw err;
  }
  const value = (res?.data || []).filter((s) => !s.is_archived);
  stagesCache = { value, expires: Date.now() + REFS_TTL_MS };
  return value;
}

/** Test hook: forget cached stages, lists and the default owner. */
function resetCaches() {
  stagesCache = null;
  listsCache = null;
  ownerCache = null;
}

const CLOSED_STAGE = /\b(won|lost|closed|ganh[oa]s?|perdid[oa]s?|fechad[oa]s?)\b/;
const stageTitle = (deal) => firstOf(deal, "stage")?.status?.title;
const isOpenDeal = (deal) => !CLOSED_STAGE.test(norm(stageTitle(deal) || ""));

/** Deals linked to a person, open ones first. */
async function dealsOfPerson(personId) {
  let deals;
  try {
    deals = await queryRecords(
      "deals",
      { associated_people: { target_object: "people", target_record_id: personId } },
      20,
    );
  } catch (err) {
    if (err.notFound && deactivated(err, "deals")) return { deals: [], dealsEnabled: false };
    throw err;
  }
  deals.sort((a, b) => (isOpenDeal(a) ? 0 : 1) - (isOpenDeal(b) ? 0 : 1));
  return { deals, dealsEnabled: true };
}

const getDeal = (id) => getRecord("deals", id, "deal");

function shapeDeal(deal) {
  const value = firstOf(deal, "value");
  return compact({
    id: idOf(deal),
    name: textValue(deal, "name"),
    stage: stageTitle(deal),
    open: isOpenDeal(deal),
    value: value ? money(value.currency_value, value.currency_code) : undefined,
    companyId: refIds(deal, "associated_company")[0],
    url: deal.web_url,
  });
}

// ─────────────────────────────── owner ───────────────────────────────

let ownerCache = null;

/**
 * Who owns what the agent creates: the configured default owner's email, else
 * the workspace member who connected Attio (from GET /v2/self). Null when
 * neither is known (an access token made by a bot user).
 * @returns {Promise<object | null>} an actor reference value for `owner` / `assignees`
 */
async function defaultOwner() {
  const email = (process.env.ATTIO_DEFAULT_OWNER_EMAIL || "").trim();
  if (email) return { workspace_member_email_address: email };
  if (ownerCache) return ownerCache.value;
  const self = await attioGet("/v2/self");
  const memberId = self?.authorized_by_workspace_member_id;
  const value = memberId
    ? { referenced_actor_type: "workspace-member", referenced_actor_id: memberId }
    : null;
  ownerCache = { value };
  return value;
}

/** The owner of a deal as an actor reference, if it is a workspace member. */
function ownerOf(deal) {
  const owner = firstOf(deal, "owner");
  return owner?.referenced_actor_type === "workspace-member" && owner.referenced_actor_id
    ? { referenced_actor_type: "workspace-member", referenced_actor_id: owner.referenced_actor_id }
    : null;
}

// ─────────────────────────────── lists ───────────────────────────────

let listsCache = null;

async function allLists() {
  if (listsCache && listsCache.expires > Date.now()) return listsCache.value;
  const res = await attioGet("/v2/lists");
  const value = res?.data || [];
  listsCache = { value, expires: Date.now() + REFS_TTL_MS };
  return value;
}

const listId = (list) => list?.id?.list_id;

/** A list by name, slug or id (leniently); refuses an ambiguous or unknown name. */
async function findList(query) {
  const lists = await allLists();
  const asked = String(query).trim();
  const bySlug = lists.find((l) => l.api_slug === asked || listId(l) === asked);
  if (bySlug) return bySlug;
  const { match, candidates } = matchByName(lists, asked, (l) => l.name);
  if (match) return match;
  throw toolError(
    "BAD_INPUT",
    `No single Attio list matches "${query}". Lists: ${lists.map((l) => l.name).join(", ") || "none"}.`,
    { details: { field: "list", candidates: candidates.map((l) => l.name) } },
  );
}

/** The list's first status attribute (its pipeline stage) and its statuses, or null. */
async function listStages(list) {
  const res = await attioGet(`/v2/lists/${listId(list)}/attributes`);
  const attribute = (res?.data || []).find((a) => a.type === "status" && !a.is_archived);
  if (!attribute) return null;
  const statuses = await attioGet(
    `/v2/lists/${listId(list)}/attributes/${attribute.api_slug}/statuses`,
  );
  return {
    slug: attribute.api_slug,
    statuses: (statuses?.data || []).filter((s) => !s.is_archived),
  };
}

/** Entries a record already has, across lists ({ list_id, list_api_slug, entry_id }). */
async function entriesOf(object, recordId) {
  const res = await attioGet(
    `/v2/objects/${object}/records/${encodeURIComponent(recordId)}/entries`,
  );
  return res?.data || [];
}

module.exports = {
  valuesOf,
  idOf,
  refIds,
  contactsOf,
  personName,
  queryRecords,
  findPersons,
  getPerson,
  resolvePerson,
  shapePerson,
  createPerson,
  isFreeMailDomain,
  getCompany,
  shapeCompany,
  findOrCreateCompany,
  dealStages,
  dealsOfPerson,
  getDeal,
  shapeDeal,
  isOpenDeal,
  stageTitle,
  defaultOwner,
  ownerOf,
  findList,
  listId,
  listStages,
  entriesOf,
  allLists,
  resetCaches,
};
