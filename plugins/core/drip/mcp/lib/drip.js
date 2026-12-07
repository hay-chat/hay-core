/**
 * Drip REST API v2 calls the tools need. https://developer.drip.com/
 *
 * Rate limit: 3,600 requests an hour per account (https://developer.drip.com/#rate-limiting).
 */

const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { drip } = require("./http");
const { fold } = require("./input");

const enc = encodeURIComponent;

/** GET /subscribers/:id_or_email. Null when Drip has no such subscriber. */
async function getSubscriber(idOrEmail) {
  try {
    const res = await drip("GET", `/subscribers/${enc(idOrEmail)}`);
    return res?.subscribers?.[0] ?? null;
  } catch (err) {
    if (err.status === 404) return null;
    throw err;
  }
}

/**
 * POST /subscribers: creates the subscriber, or updates the one with this
 * email. `tags` add, `remove_tags` remove; omitted fields are left as they are.
 * Never sends `status`, so it never resubscribes anyone.
 * https://developer.drip.com/#create-or-update-a-subscriber
 */
async function upsertSubscriber(fields) {
  const res = await drip("POST", "/subscribers", { body: { subscribers: [fields] } });
  return res?.subscribers?.[0] ?? null;
}

/** POST /events: records a custom event (204). https://developer.drip.com/#record-an-event */
function recordEvent({ email, action, properties }) {
  const event = { email, action };
  if (properties && Object.keys(properties).length) event.properties = properties;
  return drip("POST", "/events", { body: { events: [event] } });
}

/** POST /subscribers/:email/unsubscribe_all. https://developer.drip.com/#unsubscribe-from-all-mailings */
async function unsubscribeAll(email) {
  const res = await drip("POST", `/subscribers/${enc(email)}/unsubscribe_all`);
  return res?.subscribers?.[0] ?? null;
}

/** GET /subscribers/:subscriber_id/campaign_subscriptions (first page). */
async function campaignSubscriptions(subscriberId) {
  const res = await drip("GET", `/subscribers/${enc(subscriberId)}/campaign_subscriptions`);
  return Array.isArray(res?.campaign_subscriptions) ? res.campaign_subscriptions : [];
}

/** GET /campaigns (email series campaigns), optionally filtered by status. */
async function listCampaigns(status) {
  const res = await drip("GET", "/campaigns", { query: { status, sort: "name" } });
  return Array.isArray(res?.campaigns) ? res.campaigns : [];
}

/** GET /workflows, optionally filtered by status. */
async function listWorkflows(status) {
  const res = await drip("GET", "/workflows", { query: { status, sort: "name" } });
  return Array.isArray(res?.workflows) ? res.workflows : [];
}

/** POST /campaigns/:id/subscribers. https://developer.drip.com/#subscribe-someone-to-an-email-series-campaign */
async function subscribeToCampaign(campaignId, subscriber) {
  const res = await drip("POST", `/campaigns/${enc(campaignId)}/subscribers`, {
    body: { subscribers: [subscriber] },
  });
  return res?.subscribers?.[0] ?? null;
}

/** POST /workflows/:id/subscribers. https://developer.drip.com/#start-someone-on-a-workflow */
async function startWorkflow(workflowId, subscriber) {
  const res = await drip("POST", `/workflows/${enc(workflowId)}/subscribers`, {
    body: { subscribers: [subscriber] },
  });
  return res?.subscribers?.[0] ?? null;
}

/** GET /custom_field_identifiers. https://developer.drip.com/#list-all-custom-field-identifiers-used-in-an-account */
async function customFieldIdentifiers() {
  const res = await drip("GET", "/custom_field_identifiers");
  return Array.isArray(res?.custom_field_identifiers) ? res.custom_field_identifiers : [];
}

/**
 * Map `{ "Shirt size": "M" }` onto the account's custom field identifiers
 * (`shirt_size`), matching case-, accent- and separator-insensitively. Unknown
 * fields are refused with the list, so the agent never creates stray fields.
 */
async function resolveCustomFields(values) {
  const entries = Object.entries(values || {}).filter(
    ([, v]) => v !== undefined && v !== null && String(v).trim() !== "",
  );
  if (!entries.length) return {};
  const known = await customFieldIdentifiers();
  const out = {};
  const unknown = [];
  for (const [key, value] of entries) {
    const id = known.find((k) => fold(k) === fold(key));
    if (id) out[id] = String(value).trim();
    else unknown.push(key);
  }
  if (unknown.length) {
    throw toolError(
      "BAD_INPUT",
      `Drip has no custom field called ${unknown.map((u) => `"${u}"`).join(", ")}. Custom fields ` +
        `on this account: ${known.slice(0, 30).join(", ") || "none"}.`,
      { details: { unknown } },
    );
  }
  return out;
}

module.exports = {
  getSubscriber,
  upsertSubscriber,
  recordEvent,
  unsubscribeAll,
  campaignSubscriptions,
  listCampaigns,
  listWorkflows,
  subscribeToCampaign,
  startWorkflow,
  customFieldIdentifiers,
  resolveCustomFields,
};
