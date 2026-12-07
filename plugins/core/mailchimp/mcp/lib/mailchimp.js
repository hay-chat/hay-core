/**
 * The Mailchimp reads the tools share: audiences (lists), a contact's
 * membership of them, and an audience's merge fields.
 *
 *   GET /lists                                    audiences
 *   GET /lists/{list_id}/members/{subscriber_hash} one contact on one audience
 *   GET /lists/{list_id}/merge-fields              the audience's contact fields
 *
 * @see https://mailchimp.com/developer/marketing/api/lists/list/
 * @see https://mailchimp.com/developer/marketing/api/lists/members/get-member/
 * @see https://mailchimp.com/developer/marketing/api/lists/merge-fields/list-merge-fields/
 */

const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { mcApi } = require("./client");
const { norm, subscriberHash } = require("./format");

const AUDIENCE_CACHE_MS = 5 * 60 * 1000;
/** Audiences checked in one membership search; more and the agent must name one. */
const MAX_AUDIENCES_SEARCHED = 10;
/** Mailchimp allows 10 simultaneous connections per user; stay well under. */
const PARALLEL = 4;

const LIST_FIELDS = [
  "lists.id",
  "lists.name",
  "lists.stats.member_count",
  "lists.double_optin",
  "lists.subscribe_url_short",
  "lists.subscribe_url_long",
  "total_items",
].join(",");

let audienceCache = null;

function resetCaches() {
  audienceCache = null;
}

/** Every audience of the account (cached for a few minutes). */
async function listAudiences() {
  if (audienceCache && audienceCache.expires > Date.now()) return audienceCache.value;
  const res = await mcApi("GET", "/lists", {
    query: { count: 100, fields: LIST_FIELDS, sort_field: "date_created", sort_dir: "ASC" },
  });
  const value = { lists: res?.lists || [], total: res?.total_items ?? (res?.lists || []).length };
  audienceCache = { value, expires: Date.now() + AUDIENCE_CACHE_MS };
  return value;
}

function matchAudiences(lists, asked) {
  const byId = lists.find((l) => l.id === String(asked).trim());
  if (byId) return [byId];
  const want = norm(asked);
  if (!want) return [];
  const exact = lists.filter((l) => norm(l.name) === want);
  if (exact.length) return exact;
  return lists.filter((l) => norm(l.name).includes(want));
}

const candidates = (lists) => lists.map((l) => ({ id: l.id, name: l.name }));

/**
 * The one audience a write acts on: the one asked for (id or name, partial
 * names accepted), else the merchant's default audience, else the account's
 * only audience. Ambiguity is refused with the candidates, never guessed.
 */
async function resolveAudience(asked) {
  const { lists } = await listAudiences();
  if (!lists.length) {
    throw toolError(
      "PRECONDITION",
      "This Mailchimp account has no audience yet. The merchant has to create one in Mailchimp first.",
    );
  }
  const wanted =
    (asked && String(asked).trim()) || (process.env.MAILCHIMP_DEFAULT_AUDIENCE || "").trim();
  if (wanted) {
    const matches = matchAudiences(lists, wanted);
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) {
      throw toolError(
        "BAD_INPUT",
        `More than one audience matches "${wanted}". Ask which one: ${matches.map((l) => l.name).join(", ")}.`,
        { details: { audiences: candidates(matches) } },
      );
    }
    throw toolError(
      "NOT_FOUND",
      `No audience called "${wanted}". The audiences are: ${lists.map((l) => l.name).join(", ")}.`,
      { details: { audiences: candidates(lists) } },
    );
  }
  if (lists.length === 1) return lists[0];
  throw toolError(
    "BAD_INPUT",
    `This account has ${lists.length} audiences. Ask which one the customer means: ` +
      `${lists.map((l) => l.name).join(", ")}.`,
    { details: { audiences: candidates(lists) } },
  );
}

/** The audiences a read searches: the one asked for, or all of them (up to a cap). */
async function audiencesToSearch(asked) {
  if (asked && String(asked).trim()) return [await resolveAudience(asked)];
  const { lists } = await listAudiences();
  if (lists.length > MAX_AUDIENCES_SEARCHED) {
    throw toolError(
      "BAD_INPUT",
      `This account has ${lists.length} audiences. Ask which one the customer is on, then pass it as audience.`,
      { details: { audiences: candidates(lists) } },
    );
  }
  return lists;
}

/** The contact on one audience, or null when that email is not on it. */
async function getMember(audienceId, email) {
  try {
    return await mcApi("GET", `/lists/${audienceId}/members/${subscriberHash(email)}`, {
      query: { exclude_fields: "_links,stats,location,marketing_permissions,last_note" },
    });
  } catch (err) {
    if (err?.status === 404) return null;
    throw err;
  }
}

/** `[{ audience, member }]` for every searched audience the email is on. */
async function findMemberships(email, audiences) {
  const found = [];
  for (let i = 0; i < audiences.length; i += PARALLEL) {
    const batch = audiences.slice(i, i + PARALLEL);
    const members = await Promise.all(batch.map((audience) => getMember(audience.id, email)));
    members.forEach((member, j) => {
      if (member) found.push({ audience: batch[j], member });
    });
  }
  return found;
}

/** The audience's merge fields: `[{ tag, name, type, required }]`. */
async function getMergeFields(audienceId) {
  const res = await mcApi("GET", `/lists/${audienceId}/merge-fields`, {
    query: {
      count: 100,
      fields: "merge_fields.tag,merge_fields.name,merge_fields.type,merge_fields.required",
    },
  });
  return res?.merge_fields || [];
}

module.exports = {
  listAudiences,
  resolveAudience,
  audiencesToSearch,
  getMember,
  findMemberships,
  getMergeFields,
  resetCaches,
  MAX_AUDIENCES_SEARCHED,
};
