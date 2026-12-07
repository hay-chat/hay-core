/**
 * MCP response helpers and the subscriber shape the agent reads. Output carries
 * what a reply needs; Drip's links, tracking data (IP, user agent, referrer)
 * and nulls are dropped.
 */

const { toolErrorResult } = require("@hay/plugin-sdk/tool-errors");
const { centsToAmount } = require("./input");

function ok(payload) {
  return { content: [{ type: "text", text: JSON.stringify(payload ?? null, null, 2) }] };
}

/** Wrap a handler: its return value becomes an MCP result, every throw a coded error result. */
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

/** A Drip subscriber as the agent needs it. */
/**
 * A subscriber as tools return it. Custom fields, lifetime value, lead score and
 * the prospect flag are the merchant's own data about the customer: staff only.
 */
function shapeSubscriber(s, { staff = false } = {}) {
  const name = [s.first_name, s.last_name].filter(Boolean).join(" ");
  const customFields = compact(
    Object.fromEntries(Object.entries(s.custom_fields || {}).filter(([, v]) => !isEmpty(v))),
  );
  return compact({
    id: s.id,
    email: s.email,
    name,
    status: s.status,
    deliverable: typeof s.deliverable === "boolean" ? s.deliverable : undefined,
    phone: s.phone,
    smsNumber: s.sms_number,
    city: s.city,
    state: s.state,
    country: s.country,
    timeZone: s.time_zone,
    tags: s.tags,
    customFields: staff ? customFields : undefined,
    lifetimeValue:
      !staff || s.lifetime_value === undefined || s.lifetime_value === null
        ? undefined
        : centsToAmount(s.lifetime_value),
    leadScore: staff ? s.lead_score : undefined,
    prospect: staff && typeof s.prospect === "boolean" ? s.prospect : undefined,
    euConsent: s.eu_consent,
    createdAt: s.created_at,
  });
}

module.exports = { ok, handle, compact, shapeSubscriber };
