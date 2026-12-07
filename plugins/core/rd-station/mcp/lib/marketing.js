/**
 * RD Station Marketing API client. Base https://api.rd.services, Bearer token.
 * https://developers.rdstation.com/reference/introducao-rdsm
 *
 * Env (injected by the plugin worker, read at call time):
 *   RD_MARKETING_ACCESS_TOKEN  OAuth access token of the connected account
 *
 * Rate limits (https://developers.rdstation.com/reference/limite-de-requisicoes-da-api):
 * 120 requests/minute per account (500 on Advanced); per contact, 24 PATCH, 24 tag
 * POSTs and 24 funnel reads a day, and 120 events a day.
 */

const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { send } = require("./http");
const { fold } = require("./input");

const BASE_URL = "https://api.rd.services";
const PRODUCT = "RD Station Marketing";

function describe(status) {
  if (status === 401) {
    return (
      "RD Station Marketing rejected the connection (it expired or was revoked). The merchant " +
      "needs to reconnect RD Station Marketing in the plugin settings."
    );
  }
  if (status === 403) {
    return "RD Station Marketing refused this action for the connected account.";
  }
  if (status === 429) {
    return (
      "RD Station Marketing is limiting requests: too many for the account in the last minute, " +
      "or this contact reached its daily limit (24 updates or tag changes a day). Try again later."
    );
  }
  return null;
}

/** @param {string} method @param {string} path @param {{ query?: object, body?: unknown }} [options] */
async function mkt(method, path, { query, body } = {}) {
  const token = (process.env.RD_MARKETING_ACCESS_TOKEN || "").trim();
  if (!token) {
    throw toolError("INTERNAL", "RD Station Marketing is not connected for this account.");
  }
  const url = new URL(BASE_URL + path);
  for (const [key, value] of Object.entries(query || {})) {
    if (value !== undefined && value !== null && value !== "") url.searchParams.set(key, String(value));
  }
  return send({
    product: PRODUCT,
    url,
    path,
    method,
    headers: { Authorization: `Bearer ${token}` },
    body,
    describe,
  });
}

/** `email:ana@x.com` / `phone:+55…` / `uuid:…`, escaped for the path. */
function identifierPath({ uuid, email, phone }) {
  if (uuid) return `uuid:${encodeURIComponent(uuid)}`;
  if (email) return `email:${encodeURIComponent(email)}`;
  return `phone:${encodeURIComponent(phone)}`;
}

/** GET /platform/contacts/{identifier}:{value}. Null when there is no such contact. */
async function getContact(keys) {
  try {
    return await mkt("GET", `/platform/contacts/${identifierPath(keys)}`);
  } catch (err) {
    if (err.status === 404) return null;
    throw err;
  }
}

/**
 * The contact by email, then by phone. Returns `{ contact, matchedBy }` or null.
 * Two reads at most; a phone-only contact is found by phone.
 */
async function findContact({ email, phone }) {
  if (email) {
    const contact = await getContact({ email });
    if (contact) return { contact, matchedBy: "email" };
  }
  if (phone) {
    const contact = await getContact({ phone });
    if (contact) return { contact, matchedBy: "phone" };
  }
  return null;
}

/** Lifecycle stage, opportunity flag, owner and scores. Null if the read fails (24/day per contact). */
async function getFunnel(keys) {
  try {
    return await mkt("GET", `/platform/contacts/${identifierPath(keys)}/funnels/default`);
  } catch (err) {
    console.error("[rd-station] funnel read failed:", err.code || err.message);
    return null;
  }
}

/** The contact's most recent conversions (newest first). Empty if the read fails. */
async function getRecentConversions(uuid, limit = 5) {
  try {
    const events = await mkt("GET", `/platform/contacts/${encodeURIComponent(uuid)}/events`, {
      query: { event_type: "CONVERSION", order: "created_at:desc", page: 1 },
    });
    return (Array.isArray(events) ? events : []).slice(0, limit);
  } catch (err) {
    console.error("[rd-station] conversions read failed:", err.code || err.message);
    return [];
  }
}

let fieldsCache = null;

/** The account's contact fields (GET /platform/contacts/fields), cached per process. */
async function getFields() {
  if (!fieldsCache) {
    fieldsCache = mkt("GET", "/platform/contacts/fields")
      .then((res) => (Array.isArray(res?.fields) ? res.fields : []))
      .catch((err) => {
        fieldsCache = null;
        throw err;
      });
  }
  return fieldsCache;
}

const fieldLabel = (field) =>
  field?.label?.["pt-BR"] || field?.label?.default || field?.name?.["pt-BR"] || field?.name?.default || field?.api_identifier;

/**
 * Map `{ "Plano": "Pro", "cf_origem": "chat" }` to RD Station's `cf_*` keys,
 * matching each key against the custom fields' api_identifier (with or without
 * "cf_"), label or name. Unknown fields are refused with the list of options.
 */
async function resolveCustomFields(values) {
  const entries = Object.entries(values || {}).filter(
    ([, v]) => v !== undefined && v !== null && String(v).trim() !== "",
  );
  if (!entries.length) return {};
  const custom = (await getFields()).filter((f) => f.custom_field && f.api_identifier);
  const out = {};
  const unknown = [];
  for (const [key, value] of entries) {
    const k = fold(key);
    const field = custom.find((f) => {
      const id = fold(f.api_identifier);
      return (
        id === k ||
        id === `cf_${k.replace(/\s+/g, "_")}` ||
        [f.label?.default, f.label?.["pt-BR"], f.name?.default, f.name?.["pt-BR"]].some(
          (n) => n && fold(n) === k,
        )
      );
    });
    if (field) out[field.api_identifier] = Array.isArray(value) ? value.map(String) : String(value);
    else unknown.push(key);
  }
  if (unknown.length) {
    throw toolError(
      "BAD_INPUT",
      `RD Station Marketing has no custom field called ${unknown.map((u) => `"${u}"`).join(", ")}. ` +
        `Custom fields on this account: ${custom.map(fieldLabel).slice(0, 25).join(", ") || "none"}.`,
      { details: { unknown } },
    );
  }
  return out;
}

/** Custom field values on a contact (`cf_*` keys), keyed by their label. */
async function labelCustomFields(contact) {
  const keys = Object.keys(contact || {}).filter((k) => k.startsWith("cf_"));
  const present = keys.filter((k) => {
    const v = contact[k];
    return v !== null && v !== undefined && v !== "" && !(Array.isArray(v) && !v.length);
  });
  if (!present.length) return {};
  let fields = [];
  try {
    fields = await getFields();
  } catch {
    // Labels are a nicety: fall back to the raw identifiers.
  }
  const out = {};
  for (const key of present) {
    const field = fields.find((f) => f.api_identifier === key);
    out[field ? fieldLabel(field) : key] = contact[key];
  }
  return out;
}

/** PATCH /platform/contacts/{identifier}:{value}: creates or updates; `tags` replaces the list. */
function patchContact(keys, body) {
  return mkt("PATCH", `/platform/contacts/${identifierPath(keys)}`, { body });
}

/** POST /platform/contacts/{identifier}:{value}/tag: adds tags to an existing contact. */
function addTags(keys, tags) {
  return mkt("POST", `/platform/contacts/${identifierPath(keys)}/tag`, { body: { tags } });
}

/**
 * POST /platform/events?event_type=conversion: records a conversion, creating
 * or updating the contact. https://developers.rdstation.com/reference/evento-de-conversão-padrão
 */
function sendConversion(payload) {
  return mkt("POST", "/platform/events", {
    query: { event_type: "conversion" },
    body: { event_type: "CONVERSION", event_family: "CDP", payload },
  });
}

/** For tests: forget the cached field list. */
function resetCache() {
  fieldsCache = null;
}

module.exports = {
  BASE_URL,
  mkt,
  getContact,
  findContact,
  getFunnel,
  getRecentConversions,
  getFields,
  resolveCustomFields,
  labelCustomFields,
  patchContact,
  addTags,
  sendConversion,
  resetCache,
};
