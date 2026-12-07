/**
 * MCP response helpers and the shapes the agent reads. Output carries what a
 * reply needs; RD Station's internal ids and nulls are dropped.
 */

const { toolErrorResult } = require("@hay/plugin-sdk/tool-errors");
const { dealStatus, emailsOf, phonesOf } = require("./crm");

function ok(payload) {
  return { content: [{ type: "text", text: JSON.stringify(payload ?? null, null, 2) }] };
}

/**
 * Wrap a handler so its return value becomes an MCP result and every throw a
 * coded error result `{ code, retryable, message, details? }`.
 */
const handle = (fn) => async (args, extra) => {
  try {
    return ok(await fn(args, extra));
  } catch (err) {
    return toolErrorResult(err);
  }
};

const isEmpty = (value) =>
  value === null ||
  value === undefined ||
  value === "" ||
  (Array.isArray(value) && value.length === 0) ||
  (typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === 0);

/** Drop null, undefined, empty strings, empty arrays and empty objects. */
function compact(object) {
  const out = {};
  for (const [key, value] of Object.entries(object)) {
    if (!isEmpty(value)) out[key] = value;
  }
  return out;
}

/** An RD Station Marketing contact, its funnel and recent conversions. */
function shapeMarketingContact(contact, { funnel, conversions = [], customFields = {} } = {}) {
  return compact({
    uuid: contact.uuid,
    name: contact.name,
    email: contact.email,
    phone: contact.phone,
    mobilePhone: contact.mobile_phone,
    personalPhone: contact.personal_phone,
    jobTitle: contact.job_title,
    city: contact.city,
    state: contact.state,
    country: contact.country,
    website: contact.website,
    tags: contact.tags,
    lifecycleStage: funnel?.lifecycle_stage,
    opportunity: typeof funnel?.opportunity === "boolean" ? funnel.opportunity : undefined,
    owner: funnel?.contact_owner_email,
    customFields,
    recentConversions: conversions.map((e) =>
      compact({ conversion: e.event_identifier, at: e.event_timestamp }),
    ),
  });
}

/** An RD Station CRM deal (full object or a contact's deal summary). */
function shapeDeal(deal) {
  return compact({
    id: deal.id || deal._id,
    name: typeof deal.name === "string" ? deal.name.trim() : deal.name,
    status: dealStatus(deal),
    stage: deal.deal_stage?.name,
    pipeline: deal.deal_pipeline?.name,
    owner: deal.user?.name,
    amountTotal: deal.amount_total || undefined,
    createdAt: deal.created_at,
    closedAt: deal.closed_at,
    expectedCloseDate: deal.prediction_date,
    lastActivityAt: deal.last_activity_at,
  });
}

/** An RD Station CRM contact. */
function shapeCrmContact(contact) {
  return compact({
    id: contact.id || contact._id,
    name: typeof contact.name === "string" ? contact.name.trim() : contact.name,
    title: contact.title,
    emails: emailsOf(contact),
    phones: phonesOf(contact),
  });
}

module.exports = { ok, handle, compact, shapeMarketingContact, shapeDeal, shapeCrmContact };
