/**
 * RD Station CRM API v1 client. Base https://crm.rdstation.com/api/v1, the
 * user token as the `token` query parameter.
 * https://developers.rdstation.com/reference/crm-v1-introducao-e-requisitos
 *
 * Env (injected by the plugin worker, read at call time):
 *   RD_CRM_API_TOKEN  the CRM user's token (Token da instância)
 *   RD_CRM_PIPELINE   optional name of the sales pipeline new deals go to
 *
 * 120 requests per minute (https://developers.rdstation.com/reference/crm-v1-limite-de-requisicoes-da-api).
 */

const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { sameEmail, samePhone } = require("@hay/plugin-sdk/identity");
const { send } = require("./http");
const { matchByName } = require("./input");

const BASE_URL = "https://crm.rdstation.com/api/v1";
const PRODUCT = "RD Station CRM";

function describe(status) {
  if (status === 401) {
    return (
      "RD Station CRM rejected the token (it was changed, or the user was deactivated). The " +
      "merchant needs to copy the token again from RD Station CRM into the plugin settings."
    );
  }
  if (status === 429) {
    return "RD Station CRM is limiting requests (120 per minute). Try again in a minute.";
  }
  return null;
}

/** @param {string} method @param {string} path @param {{ query?: object, body?: unknown }} [options] */
async function crm(method, path, { query, body } = {}) {
  const token = (process.env.RD_CRM_API_TOKEN || "").trim();
  if (!token) throw toolError("INTERNAL", "RD Station CRM is not connected for this account.");
  const url = new URL(BASE_URL + path);
  for (const [key, value] of Object.entries(query || {})) {
    if (value !== undefined && value !== null && value !== "") url.searchParams.set(key, String(value));
  }
  url.searchParams.set("token", token);
  return send({ product: PRODUCT, url, path, method, headers: {}, body, describe });
}

const emailsOf = (contact) => (contact?.emails || []).map((e) => e?.email).filter(Boolean);
const phonesOf = (contact) => (contact?.phones || []).map((p) => p?.phone).filter(Boolean);

/** A phone as the CRM may store it: national digits (11987654321) for Brazilian numbers. */
function nationalPhone(phone) {
  const digits = String(phone || "").replace(/\D/g, "");
  return digits.startsWith("55") && (digits.length === 12 || digits.length === 13)
    ? digits.slice(2)
    : digits;
}

/**
 * CRM contacts with this email or phone (GET /contacts?email= / ?phone=), kept
 * only when the email or phone really matches. The phone filter is tried with
 * the international and the national form, since the CRM stores what was typed.
 * TODO(verify): whether the CRM's phone filter is exact or partial on a live account.
 */
async function findContacts({ email, phone }) {
  if (email) {
    const res = await crm("GET", "/contacts", { query: { email, limit: 20 } });
    const found = (res?.contacts || []).filter((c) => emailsOf(c).some((e) => sameEmail(e, email)));
    if (found.length) return found;
  }
  if (phone) {
    for (const variant of [...new Set([phone.replace(/^\+/, ""), nationalPhone(phone)])]) {
      const res = await crm("GET", "/contacts", { query: { phone: variant, limit: 20 } });
      const found = (res?.contacts || []).filter((c) => phonesOf(c).some((p) => samePhone(p, phone)));
      if (found.length) return found;
    }
  }
  return [];
}

/** GET /deals/{id}. Null when there is no such deal. */
async function getDeal(id) {
  try {
    return await crm("GET", `/deals/${encodeURIComponent(id)}`);
  } catch (err) {
    if (err.status === 404) return null;
    throw err;
  }
}

/** GET /deals/{id}/contacts: the people on a deal. */
async function getDealContacts(id) {
  const res = await crm("GET", `/deals/${encodeURIComponent(id)}/contacts`, { query: { limit: 20 } });
  return res?.contacts || [];
}

let meCache = null;

/** The user the token belongs to (GET /users/me), cached per process. */
async function me() {
  if (!meCache) {
    meCache = crm("GET", "/users/me").catch((err) => {
      meCache = null;
      throw err;
    });
  }
  return meCache;
}

/**
 * The stages new deals go to: those of the pipeline named `pipelineName`
 * (GET /deal_pipelines), or of the account's default pipeline
 * (GET /deal_stages without a pipeline id), ordered.
 */
async function pipelineStages(pipelineName) {
  if (pipelineName) {
    const pipelines = await crm("GET", "/deal_pipelines", { query: { limit: 200 } });
    const list = Array.isArray(pipelines) ? pipelines : pipelines?.deal_pipelines || [];
    const pipeline = matchByName(list, pipelineName, { what: "CRM sales pipeline" });
    const stages = [...(pipeline.deal_stages || [])].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
    return { pipeline: { id: pipeline.id, name: pipeline.name }, stages };
  }
  const res = await crm("GET", "/deal_stages", { query: { limit: 12 } });
  const stages = [...(res?.deal_stages || [])].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  const first = stages[0]?.deal_pipeline;
  return { pipeline: first ? { id: first.id, name: first.name } : null, stages };
}

/** "open" | "won" | "lost" | "paused", from a deal or a contact's deal summary. */
function dealStatus(deal) {
  if (deal?.win === true || deal?.win === "true") return "won";
  if (deal?.win === false || deal?.win === "false") return "lost";
  if (deal?.hold === true || deal?.hold === "true") return "paused";
  return "open";
}

function createDeal(body) {
  return crm("POST", "/deals", { body });
}

/**
 * The writable fields of a contact as GET /contacts/{id} returns it, in the
 * shape PUT /contacts/{id} takes. The docs do not say whether PUT merges or
 * replaces omitted fields, so every one is sent back as it was.
 * https://developers.rdstation.com/reference/crm-v1-get-contact
 * https://developers.rdstation.com/reference/crm-v1-update-contact
 */
function writableContact(contact) {
  const birthday = contact.birthday;
  const hasBirthday =
    birthday && typeof birthday === "object" && (birthday.day || birthday.month || birthday.year);
  const strip = (list, keys) =>
    (list || []).map((item) => Object.fromEntries(keys.filter((k) => item[k] !== undefined).map((k) => [k, item[k]])));
  const out = {
    name: contact.name,
    title: contact.title,
    facebook: contact.facebook,
    linkedin: contact.linkedin,
    skype: contact.skype,
    birthday: hasBirthday ? strip([birthday], ["day", "month", "year"])[0] : undefined,
    organization_id: contact.organization_id || contact.organization?._id || contact.organization?.id,
    emails: strip(contact.emails, ["email"]),
    phones: strip(contact.phones, ["phone", "type"]),
    contact_custom_fields: strip(contact.contact_custom_fields, ["custom_field_id", "value"]),
    legal_bases: strip(contact.legal_bases, ["category", "type", "status"]),
    deal_ids: contact.deal_ids || (contact.deals || []).map((d) => d.id || d._id).filter(Boolean),
  };
  return Object.fromEntries(Object.entries(out).filter(([, v]) => v !== undefined && v !== null));
}

/**
 * Link a deal to an existing contact. POST /deals cannot reference an existing
 * contact (its `contacts` items have no id; they create new people), so the
 * contact is read in full and written back with the deal added to deal_ids.
 */
async function linkDealToContact(contactId, dealId) {
  const contact = await crm("GET", `/contacts/${encodeURIComponent(contactId)}`);
  const body = writableContact(contact || {});
  body.deal_ids = [...new Set([...(body.deal_ids || []), dealId])];
  return crm("PUT", `/contacts/${encodeURIComponent(contactId)}`, { body: { contact: body } });
}

function createNote(activity) {
  return crm("POST", "/activities", { body: { activity } });
}

function createTask(task) {
  return crm("POST", "/tasks", { body: { task } });
}

/** For tests: forget the cached user. */
function resetCache() {
  meCache = null;
}

module.exports = {
  BASE_URL,
  crm,
  emailsOf,
  phonesOf,
  findContacts,
  getDeal,
  getDealContacts,
  me,
  pipelineStages,
  dealStatus,
  createDeal,
  writableContact,
  linkDealToContact,
  createNote,
  createTask,
  resetCache,
};
