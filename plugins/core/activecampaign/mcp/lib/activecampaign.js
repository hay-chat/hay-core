/**
 * ActiveCampaign lookups the tools share: contacts by email, and the account's
 * lists, custom fields, tags and pipelines resolved from the names customers
 * use. Account-wide catalogues (lists, fields, pipelines, the API user) are
 * cached for a few minutes: they rarely change and the API allows only five
 * requests per second.
 *
 * Endpoints (all under https://<account>.api-us1.com/api/3):
 *   GET  /contacts?email=                https://developers.activecampaign.com/reference/list-all-contacts
 *   POST /contact/sync                   https://developers.activecampaign.com/reference/sync-a-contacts-data
 *   GET  /lists                          https://developers.activecampaign.com/reference/retrieve-all-lists
 *   GET  /fields                         https://developers.activecampaign.com/reference/retrieve-fields
 *   GET  /tags?search= | ?ids=           https://developers.activecampaign.com/reference/retrieve-all-tags
 *   GET  /tags/{id}                      https://developers.activecampaign.com/reference/retrieve-a-tag
 *   GET  /dealGroups (+ dealStages)      https://developers.activecampaign.com/reference/list-all-pipelines
 *   GET  /contacts/{id}/deals            https://developers.activecampaign.com/reference/retrieve-contact-deals
 *   GET  /users/me                       https://developers.activecampaign.com/reference/get-user-loggedin
 */

const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { acApi, acRequest, acListAll } = require("./client");
const { matchByName, norm } = require("./format");

const CACHE_TTL_MS = 5 * 60 * 1000;
let cache = {};

function resetCaches() {
  cache = {};
}

async function cached(key, load) {
  const hit = cache[key];
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.value;
  const value = await load();
  cache[key] = { at: Date.now(), value };
  return value;
}

// ───────────────────────────── contacts ─────────────────────────────

/** The contact with exactly this email, or null. */
async function findContactByEmail(email) {
  const res = await acApi("GET", "/contacts", { query: { email } });
  const contacts = Array.isArray(res?.contacts) ? res.contacts : [];
  return contacts.find((c) => norm(c.email) === norm(email)) ?? null;
}

/** The contact for this email, or a NOT_FOUND that tells the agent what to do. */
async function requireContact(email) {
  const contact = await findContactByEmail(email);
  if (!contact) {
    throw toolError(
      "NOT_FOUND",
      `There is no ActiveCampaign contact with the email ${email}. If the customer wants to be ` +
        "added, use activecampaign_update_contact (it creates the contact).",
    );
  }
  return contact;
}

/**
 * Create or update a contact by email (POST /contact/sync). Only the fields
 * sent change. Returns `{ contact, created }` (201 = created, 200 = updated).
 */
async function syncContact(contact) {
  const { status, data } = await acRequest("POST", "/contact/sync", { body: { contact } });
  return { contact: data?.contact ?? null, created: status === 201 };
}

/** The contact for this email, created with just the email when missing. */
async function ensureContact(email) {
  const existing = await findContactByEmail(email);
  if (existing) return { contact: existing, created: false };
  return syncContact({ email });
}

// ─────────────────────────── catalogues ─────────────────────────────

const getLists = () => cached("lists", async () => (await acListAll("/lists", "lists")).items);

const getFields = () =>
  cached(
    "fields",
    async () => (await acListAll("/fields", "fields", { exclude_field_options: 1 })).items,
  );

/** Pipelines with their stages (sorted by `order`). */
const getPipelines = () =>
  cached("pipelines", async () => {
    const { items, sideloaded } = await acListAll(
      "/dealGroups",
      "dealGroups",
      {},
      {
        sideloads: ["dealStages"],
      },
    );
    const stages = sideloaded.dealStages;
    return items.map((p) => ({
      id: String(p.id),
      title: p.title,
      currency: p.currency,
      autoassign: String(p.autoassign ?? "") === "1",
      stages: stages
        .filter((s) => String(s.group) === String(p.id))
        .sort((a, b) => Number(a.order) - Number(b.order))
        .map((s) => ({ id: String(s.id), title: s.title, order: Number(s.order) })),
    }));
  });

const currentUser = () => cached("me", async () => (await acApi("GET", "/users/me"))?.user ?? null);

/**
 * Resolve one item of a catalogue by name or id. Ambiguity and absence are
 * BAD_INPUT / NOT_FOUND errors that list what the agent can offer instead.
 */
function pick(items, query, nameOf, what) {
  const { match, candidates } = matchByName(items, query, nameOf);
  if (match) return match;
  if (candidates.length > 1) {
    throw toolError(
      "BAD_INPUT",
      `"${query}" matches several ${what}s: ${candidates.map(nameOf).join(", ")}. Ask which one.`,
      { details: { matches: candidates.map((c) => ({ id: String(c.id), name: nameOf(c) })) } },
    );
  }
  const available = items.slice(0, 25).map(nameOf);
  throw toolError(
    "NOT_FOUND",
    `There is no ${what} called "${query}" in ActiveCampaign.` +
      (available.length ? ` Available: ${available.join(", ")}.` : ""),
    { details: { available } },
  );
}

async function resolveList(query) {
  return pick(await getLists(), query, (l) => l.name, "list");
}

/** A custom field by title, personalisation tag (%FIELD% or FIELD) or id. */
async function resolveField(key) {
  const fields = await getFields();
  const bare = String(key).trim().replace(/^%|%$/g, "");
  const byTag = fields.find((f) => f.perstag && norm(f.perstag) === norm(bare));
  if (byTag) return byTag;
  return pick(fields, key, (f) => f.title, "custom field");
}

/**
 * The contact tag named exactly `name` (case-insensitive), or an error with
 * close matches. Tags are never created here: a tag is account set-up (it can
 * start automations), so an unknown name is refused with suggestions.
 */
async function resolveTag(name) {
  const res = await acApi("GET", "/tags", { query: { search: name } });
  const tags = (Array.isArray(res?.tags) ? res.tags : []).filter(
    (t) => !t.tagType || t.tagType === "contact",
  );
  const exact = tags.find((t) => norm(t.tag) === norm(name));
  if (exact) return exact;
  const close = tags.slice(0, 10).map((t) => t.tag);
  throw toolError(
    "NOT_FOUND",
    `There is no tag called "${name}" in ActiveCampaign.` +
      (close.length
        ? ` Similar tags: ${close.join(", ")}. Use the exact name.`
        : " Tags are created by your team in ActiveCampaign."),
    { details: { similar: close } },
  );
}

/** Tag names by id. Fetches in one call, then one by one for any the list missed. */
async function tagNames(ids) {
  const wanted = [...new Set(ids.map(String))];
  if (!wanted.length) return new Map();
  const names = new Map();
  const res = await acApi("GET", "/tags", { query: { ids: wanted.join(",") } });
  for (const t of Array.isArray(res?.tags) ? res.tags : []) {
    if (wanted.includes(String(t.id))) names.set(String(t.id), t.tag);
  }
  const missing = wanted.filter((id) => !names.has(id));
  const fetched = await Promise.all(
    missing.map((id) =>
      acApi("GET", `/tags/${encodeURIComponent(id)}`).then((r) => r?.tag ?? null),
    ),
  );
  for (const t of fetched) if (t) names.set(String(t.id), t.tag);
  return names;
}

/** Deals where the contact is the primary contact. */
async function contactDeals(contactId) {
  const res = await acApi("GET", `/contacts/${encodeURIComponent(contactId)}/deals`);
  return Array.isArray(res?.deals) ? res.deals : [];
}

const DEAL_STATUS = { 0: "open", 1: "won", 2: "lost" };
const LIST_STATUS = { 0: "unconfirmed", 1: "subscribed", 2: "unsubscribed", 3: "bounced" };

module.exports = {
  resetCaches,
  findContactByEmail,
  requireContact,
  syncContact,
  ensureContact,
  getLists,
  getFields,
  getPipelines,
  currentUser,
  pick,
  resolveList,
  resolveField,
  resolveTag,
  tagNames,
  contactDeals,
  DEAL_STATUS,
  LIST_STATUS,
};
