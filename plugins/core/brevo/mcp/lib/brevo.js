/**
 * Brevo lookups the tools share: the contact by email, and the account's lists,
 * contact attributes and CRM pipelines resolved from the names customers use.
 * Account-wide catalogues are cached for a few minutes: they rarely change and
 * CRM endpoints may have a low hourly limit.
 *
 * Endpoints (all under https://api.brevo.com/v3):
 *   GET  /contacts/{email}?identifierType=email_id  https://developers.brevo.com/reference/get-contact-info
 *   POST /contacts                                  https://developers.brevo.com/reference/create-contact
 *   GET  /contacts/lists?limit=&offset=             https://developers.brevo.com/reference/get-lists
 *   GET  /contacts/attributes                       https://developers.brevo.com/reference/get-attributes
 *   GET  /crm/pipeline/details/all                  https://developers.brevo.com/reference/get-all-pipelines
 *   GET  /crm/deals?filters[linkedContactsIds]=     https://developers.brevo.com/reference/get-all-deals
 */

const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { brevoApi, BrevoApiError } = require("./client");
const { matchByName, norm } = require("./format");

const CACHE_TTL_MS = 5 * 60 * 1000;
const LIST_PAGE = 50;
const MAX_LIST_PAGES = 10;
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

/** The contact with this email, or null. */
async function findContact(email) {
  try {
    const contact = await brevoApi("GET", `/contacts/${encodeURIComponent(email)}`, {
      query: { identifierType: "email_id" },
    });
    return contact && contact.id !== undefined ? contact : null;
  } catch (err) {
    if (err instanceof BrevoApiError && err.code === "NOT_FOUND") return null;
    throw err;
  }
}

/** The contact for this email, or a NOT_FOUND that tells the agent what to do. */
async function requireContact(email) {
  const contact = await findContact(email);
  if (!contact) {
    throw toolError(
      "NOT_FOUND",
      `There is no Brevo contact with the email ${email}. If the customer wants to be added, use ` +
        "brevo_update_contact or brevo_add_to_list (both create the contact).",
    );
  }
  return contact;
}

/** Create a contact; returns its id. Never sets updateEnabled or forceMerge. */
async function createContact({ email, attributes, listIds }) {
  const body = { email };
  if (attributes && Object.keys(attributes).length) body.attributes = attributes;
  if (listIds && listIds.length) body.listIds = listIds;
  const res = await brevoApi("POST", "/contacts", { body });
  return res?.id !== undefined ? Number(res.id) : null;
}

// ─────────────────────────── catalogues ─────────────────────────────

const getLists = () =>
  cached("lists", async () => {
    const lists = [];
    for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
      const res = await brevoApi("GET", "/contacts/lists", {
        query: { limit: LIST_PAGE, offset: page * LIST_PAGE, sort: "asc" },
      });
      const batch = Array.isArray(res?.lists) ? res.lists : [];
      lists.push(...batch.map((l) => ({ id: Number(l.id), name: String(l.name ?? "") })));
      const total = Number(res?.count);
      if (batch.length < LIST_PAGE || (Number.isFinite(total) && lists.length >= total)) break;
    }
    return lists;
  });

const getAttributes = () =>
  cached("attributes", async () => {
    const res = await brevoApi("GET", "/contacts/attributes");
    return Array.isArray(res?.attributes) ? res.attributes : [];
  });

/** Pipelines with their stages, in Brevo's order. */
const getPipelines = () =>
  cached("pipelines", async () => {
    const res = await brevoApi("GET", "/crm/pipeline/details/all");
    return (Array.isArray(res) ? res : []).map((p) => ({
      id: String(p.pipeline),
      name: String(p.pipeline_name ?? ""),
      stages: (Array.isArray(p.stages) ? p.stages : []).map((s) => ({
        id: String(s.id),
        name: String(s.name ?? ""),
      })),
    }));
  });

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
    `There is no ${what} called "${query}" in Brevo.` +
      (available.length ? ` Available: ${available.join(", ")}.` : ""),
    { details: { available } },
  );
}

async function resolveList(query) {
  return pick(await getLists(), query, (l) => l.name, "list");
}

/** Deals linked to the contact (first 50, newest first). */
async function contactDeals(contactId) {
  const res = await brevoApi("GET", "/crm/deals", {
    query: { "filters[linkedContactsIds]": contactId, limit: 50 },
  });
  return Array.isArray(res?.items) ? res.items : [];
}

/** The name the customer knows a deal by. */
const dealName = (deal) => String(deal?.attributes?.deal_name ?? "");

/** True when two deal names are the same request. */
const sameDealName = (a, b) => norm(a) === norm(b);

module.exports = {
  resetCaches,
  findContact,
  requireContact,
  createContact,
  getLists,
  getAttributes,
  getPipelines,
  pick,
  resolveList,
  contactDeals,
  dealName,
  sameDealName,
};
