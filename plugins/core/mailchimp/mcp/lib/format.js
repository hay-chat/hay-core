/**
 * MCP response helpers, input normalising and the shapes the agent reads.
 * Output carries what a reply needs; Mailchimp's `_links`, stats and nulls are dropped.
 */

const crypto = require("node:crypto");
const { toolError, toolErrorResult } = require("@hay/plugin-sdk/tool-errors");

function ok(payload) {
  return { content: [{ type: "text", text: JSON.stringify(payload ?? null, null, 2) }] };
}

/**
 * Wrap a handler so its return value becomes an MCP result and every throw a
 * coded error result `{ code, retryable, message, details? }`. The MCP `extra`
 * (with core's `_meta`, see lib/access.js) is passed through.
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

/** Lowercase, strip accents and punctuation, collapse whitespace. */
function norm(value) {
  return String(value ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/** Trimmed, lower-cased email; BAD_INPUT when it is not one. */
function cleanEmail(value, field = "email") {
  const email = String(value ?? "")
    .trim()
    .replace(/^mailto:/i, "")
    .toLowerCase();
  if (!/^[^\s@()<>,;]+@[^\s@()<>,;]+\.[^\s@()<>,;]+$/.test(email)) {
    throw toolError(
      "BAD_INPUT",
      value
        ? `"${String(value).trim()}" is not a valid email. Ask the customer to check it.`
        : "Ask the customer for their email address.",
      { details: { field } },
    );
  }
  return email;
}

/**
 * Mailchimp addresses a member by the MD5 hash of the lower-cased email.
 * @see https://mailchimp.com/developer/marketing/api/lists/members/get-member/
 */
function subscriberHash(email) {
  return crypto.createHash("md5").update(email.toLowerCase()).digest("hex");
}

/** Tag names as the customer said them: trimmed, de-duplicated (case-insensitive). */
function cleanTags(list) {
  const seen = new Set();
  const out = [];
  for (const raw of list || []) {
    const name = String(raw ?? "")
      .trim()
      .replace(/\s+/g, " ");
    if (!name || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    out.push(name.slice(0, 100));
  }
  return out;
}

/** Merge field values without the empty ones; an empty address object is dropped too. */
function cleanMergeFields(fields) {
  const out = {};
  for (const [tag, value] of Object.entries(fields || {})) {
    if (value && typeof value === "object") {
      const address = compact(value);
      if (Object.keys(address).length) out[tag] = address;
    } else if (!isEmpty(value)) {
      out[tag] = value;
    }
  }
  return out;
}

/** What a status means, in words the agent can relay. */
const STATUS_MEANING = {
  subscribed: "subscribed to marketing emails",
  pending: "waiting to confirm the subscription (double opt-in email sent)",
  unsubscribed: "unsubscribed from marketing emails",
  cleaned: "removed because emails to this address bounced",
  transactional: "on the audience but not subscribed to marketing emails",
  archived: "archived (not receiving emails)",
};

/** A list member as the agent reads it. */
/** `staff`: the merchant's own flags about the contact (VIP) are shown to staff only. */
function shapeMember(member, audience, { staff = false } = {}) {
  return compact({
    audience: audience?.name,
    audienceId: audience?.id || member.list_id,
    email: member.email_address,
    status: member.status,
    statusMeaning: STATUS_MEANING[member.status],
    name: [member.merge_fields?.FNAME, member.merge_fields?.LNAME]
      .filter((part) => typeof part === "string" && part.trim())
      .join(" "),
    tags: (member.tags || []).map((t) => t.name).filter(Boolean),
    tagsCount: member.tags_count > (member.tags || []).length ? member.tags_count : undefined,
    mergeFields: cleanMergeFields(member.merge_fields),
    language: member.language,
    vip: (staff && member.vip) || undefined,
    subscribedAt: member.timestamp_opt || member.timestamp_signup,
    lastChanged: member.last_changed,
    unsubscribeReason: member.status === "unsubscribed" ? member.unsubscribe_reason : undefined,
  });
}

/** An audience (list) as the agent reads it. */
function shapeAudience(list) {
  return compact({
    id: list.id,
    name: list.name,
    members: list.stats?.member_count,
    doubleOptIn: Boolean(list.double_optin),
    signupFormUrl: list.subscribe_url_short || list.subscribe_url_long,
  });
}

/**
 * One activity-feed item. Types and fields per the activity schemas:
 * @see https://mailchimp.com/developer/marketing/api-concepts/alternative-schemas/
 */
function shapeActivity(item, { staff = false } = {}) {
  return compact({
    type: item.activity_type,
    at: item.created_at_timestamp,
    campaign: item.campaign_title,
    link: item.link_clicked,
    bounceType: item.bounce_type,
    unsubscribeReason: item.unsubscribe_reason,
    byAdmin: item.is_admin_unsubscribed || undefined,
    // Notes are the team's internal notes on the contact: staff only.
    note: staff && typeof item.note_text === "string" ? item.note_text : undefined,
  });
}

module.exports = {
  ok,
  handle,
  compact,
  norm,
  cleanEmail,
  cleanTags,
  subscriberHash,
  shapeMember,
  shapeAudience,
  shapeActivity,
  STATUS_MEANING,
};
