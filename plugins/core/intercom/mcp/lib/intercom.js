/**
 * Intercom lookups the tools share: the acting teammate, contacts, teams and
 * teammates, tags, conversations, and who may touch a conversation.
 *
 * Endpoints (API 2.18):
 *   GET  /me                         the teammate the token belongs to (acts on every write)
 *   POST /contacts/search            contacts by email or phone
 *   GET  /contacts/{id}              one contact
 *   POST /contacts                   create a lead (hand-off for someone Intercom does not know)
 *   GET  /teams, GET /admins         assignment targets
 *   GET  /tags, POST /tags           tag lookup / create-if-missing
 *   GET  /conversations/{id}         one conversation with its parts (display_as=plaintext)
 *   POST /conversations/search       a contact's conversations
 */

const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { assertOwnsRecord } = require("@hay/plugin-sdk/identity");
const { intercom, IntercomApiError } = require("./client");
const { compact, htmlToText, isoTime, normalizeName, truncate } = require("./format");

/** Every conversation Hay.chat hands off carries this tag, so teams can build views and rules on it. */
const HAY_HANDOFF_TAG = "hay_chat_handoff";
/** Added to a hand-off for a caller nobody verified (their contact is a new lead). */
const UNVERIFIED_TAG = "hay_identity_unverified";

/**
 * Conversation part types the customer saw: messages (`comment`) and replies
 * that also opened, closed or reassigned the conversation. Everything else
 * (notes, note_and_reopen, assignment, events, and types this API version does
 * not know, returned as `unknown`) is shown to staff only. Intercom publishes
 * no full list of part types, so this is an allow-list: a new type stays hidden.
 */
const CUSTOMER_VISIBLE_PARTS = new Set(["comment", "open", "close", "assign_and_reopen"]);
const MAX_PARTS = 15;
const MAX_PART_CHARS = 1500;

// Workspace-level lookups change rarely; one worker serves one org.
let mePromise = null;
let teamsPromise = null;
let adminsPromise = null;

function resetCache() {
  mePromise = null;
  teamsPromise = null;
  adminsPromise = null;
}

/** The teammate who connected Intercom: Intercom requires an `admin_id` on every write. */
async function currentAdmin() {
  if (!mePromise) {
    mePromise = intercom("GET", "/me").then((me) => {
      if (!me?.id) throw toolError("INTERNAL", "Intercom did not say which teammate is connected.");
      return { id: String(me.id), name: me.name || null };
    });
    mePromise.catch(() => {
      mePromise = null;
    });
  }
  return mePromise;
}

function cached(getter, setter, load) {
  const existing = getter();
  if (existing) return existing;
  const promise = load();
  setter(promise);
  promise.catch(() => setter(null));
  return promise;
}

const listTeams = () =>
  cached(
    () => teamsPromise,
    (p) => (teamsPromise = p),
    async () => (await intercom("GET", "/teams"))?.teams || [],
  );

const listAdmins = () =>
  cached(
    () => adminsPromise,
    (p) => (adminsPromise = p),
    async () => (await intercom("GET", "/admins"))?.admins || [],
  );

function cleanEmail(email) {
  const value = String(email || "")
    .trim()
    .toLowerCase();
  if (!value) return null;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) {
    throw toolError(
      "BAD_INPUT",
      `"${email}" is not an email address. Ask the customer to check it.`,
    );
  }
  return value;
}

function cleanPhone(phone) {
  const value = String(phone || "").trim();
  if (!value) return null;
  if (value.replace(/\D/g, "").length < 6) {
    throw toolError("BAD_INPUT", `"${phone}" is not a phone number. Ask the customer to check it.`);
  }
  return value;
}

/**
 * Contacts with this email or phone. Intercom matches the stored value exactly.
 * TODO(verify): whether Intercom normalises phone numbers before matching; until
 * then the number is sent as the customer typed it.
 */
async function searchContacts({ email, phone }) {
  const query = email
    ? { field: "email", operator: "=", value: email }
    : { field: "phone", operator: "=", value: phone };
  const result = await intercom("POST", "/contacts/search", {
    body: { query, pagination: { per_page: 10 } },
  });
  return Array.isArray(result?.data) ? result.data : [];
}

/** Users before leads, then the most recently seen. */
function byBestMatch(a, b) {
  if (a.role !== b.role) return a.role === "user" ? -1 : 1;
  return (b.last_seen_at || b.updated_at || 0) - (a.last_seen_at || a.updated_at || 0);
}

async function getContact(id) {
  return intercom("GET", `/contacts/${encodeURIComponent(id)}`);
}

/** "#123", "123", or an Intercom inbox link ending in the id → "123". */
function parseConversationId(value) {
  const raw = String(value || "").trim();
  const match = raw.match(/(\d+)\/?(?:[?#].*)?$/) || raw.match(/^#?(\d+)$/);
  if (!match) {
    throw toolError(
      "BAD_INPUT",
      `"${value}" is not an Intercom conversation id. Use the id from intercom_find_customer ` +
        "or intercom_get_conversation (digits only, e.g. 215467893).",
    );
  }
  return match[1];
}

async function getConversation(id) {
  try {
    return await intercom("GET", `/conversations/${id}`, { query: { display_as: "plaintext" } });
  } catch (err) {
    if (err instanceof IntercomApiError && err.status === 404) {
      throw toolError(
        "NOT_FOUND",
        `There is no Intercom conversation ${id}. Look the customer up with ` +
          "intercom_find_customer to see their conversations.",
        { details: { conversationId: id } },
      );
    }
    throw err;
  }
}

/** Emails and phones of the people in a conversation, for the ownership check. */
async function conversationIdentities(conversation) {
  const contacts = conversation?.contacts?.contacts || [];
  const emails = contacts.map((c) => c.email).filter(Boolean);
  // The conversation lists contacts by id and email only; the phone needs the contact.
  const full = await Promise.all(
    contacts.slice(0, 3).map((c) => getContact(c.id).catch(() => null)),
  );
  const phones = full.map((c) => c?.phone).filter(Boolean);
  for (const c of full) if (c?.email) emails.push(c.email);
  return { emails, phones };
}

/**
 * Staff may touch any conversation; a verified customer only one they are part
 * of; an unverified caller none (a conversation id alone proves nothing).
 */
async function assertCanTouchConversation(identity, conversation) {
  if (identity.trust === "staff") return;
  assertOwnsRecord(identity, await conversationIdentities(conversation));
}

function nameMatches(candidate, query) {
  const name = normalizeName(candidate);
  return name === query || name.includes(query);
}

/**
 * A team or teammate by name (or teammate email). Exact match wins; several
 * partial matches are returned as candidates instead of a guess.
 *
 * @param {string} query
 * @param {{ kinds?: Array<"team"|"admin"> }} [options]
 * @returns {Promise<{ type: "team"|"admin", id: string, name: string }>}
 */
async function resolveAssignee(query, { kinds = ["team", "admin"] } = {}) {
  const wanted = normalizeName(query);
  if (!wanted) throw toolError("BAD_INPUT", "Say which team or teammate to assign to.");
  const [teams, admins] = await Promise.all([
    kinds.includes("team") ? listTeams() : [],
    kinds.includes("admin") ? listAdmins() : [],
  ]);
  const candidates = [
    ...teams.map((t) => ({ type: "team", id: String(t.id), name: t.name })),
    ...admins.map((a) => ({ type: "admin", id: String(a.id), name: a.name, email: a.email })),
  ];
  const exact = candidates.filter(
    (c) => normalizeName(c.name) === wanted || normalizeName(c.email) === wanted,
  );
  const matches = exact.length ? exact : candidates.filter((c) => nameMatches(c.name, wanted));
  if (matches.length === 1) {
    const { type, id, name } = matches[0];
    return { type, id, name };
  }
  if (!matches.length) {
    throw toolError(
      "NOT_FOUND",
      `No Intercom ${kinds.length === 1 ? kinds[0] : "team or teammate"} is called "${query}". ` +
        "Call intercom_list_teams to see who can take conversations.",
      { details: { available: candidates.slice(0, 20).map((c) => `${c.name} (${c.type})`) } },
    );
  }
  throw toolError(
    "BAD_INPUT",
    `"${query}" matches several: ${matches.map((m) => `${m.name} (${m.type})`).join(", ")}. ` +
      "Use the full name.",
    { details: { matches: matches.map(({ type, id, name }) => ({ type, id, name })) } },
  );
}

/**
 * Tag ids for these names: existing tags matched case-insensitively, missing
 * ones created (Intercom's POST /tags creates a tag when the name is new).
 */
async function resolveTags(names) {
  const wanted = [...new Set(names.map((n) => String(n).trim()).filter(Boolean))];
  if (!wanted.length) return [];
  const existing = (await intercom("GET", "/tags"))?.data || [];
  const byName = new Map(existing.map((t) => [normalizeName(t.name), t]));
  const tags = [];
  for (const name of wanted) {
    const found = byName.get(normalizeName(name));
    if (found) {
      tags.push({ id: String(found.id), name: found.name });
      continue;
    }
    if (name.length > 191) {
      throw toolError(
        "BAD_INPUT",
        `The tag "${truncate(name, 40)}" is too long (191 characters max).`,
      );
    }
    const created = await intercom("POST", "/tags", { body: { name } });
    tags.push({ id: String(created.id), name: created.name || name });
  }
  return tags;
}

async function tagConversation(conversationId, tags, adminId) {
  for (const tag of tags) {
    await intercom("POST", `/conversations/${conversationId}/tags`, {
      body: { id: tag.id, admin_id: adminId },
    });
  }
}

async function nameLookups() {
  const [teams, admins] = await Promise.all([
    listTeams().catch(() => []),
    listAdmins().catch(() => []),
  ]);
  return {
    team: new Map(teams.map((t) => [String(t.id), t.name])),
    admin: new Map(admins.map((a) => [String(a.id), a.name])),
  };
}

function assigneeOf(conversation, names) {
  const adminId = conversation.admin_assignee_id ? String(conversation.admin_assignee_id) : null;
  const teamId = conversation.team_assignee_id ? String(conversation.team_assignee_id) : null;
  return compact({
    teammate: adminId && adminId !== "0" ? names.admin.get(adminId) || `teammate ${adminId}` : null,
    team: teamId && teamId !== "0" ? names.team.get(teamId) || `team ${teamId}` : null,
  });
}

function statusSentence(conversation) {
  if (conversation.state === "snoozed" && conversation.snoozed_until) {
    return `snoozed until ${isoTime(conversation.snoozed_until)}`;
  }
  return conversation.state || (conversation.open ? "open" : "closed");
}

/** One line per conversation for lists. */
function shapeConversationSummary(conversation, names) {
  const source = conversation.source || {};
  return compact({
    id: String(conversation.id),
    title: conversation.title || source.subject || null,
    firstMessage: truncate(htmlToText(source.body), 200),
    status: statusSentence(conversation),
    assignedTo: assigneeOf(conversation, names),
    ticket: conversation.ticket
      ? compact({ id: conversation.ticket.id, state: conversation.ticket.state })
      : null,
    tags: (conversation.tags?.tags || []).map((t) => t.name),
    priority:
      conversation.priority && conversation.priority !== "none" ? conversation.priority : null,
    waitingSince: isoTime(conversation.waiting_since),
    createdAt: isoTime(conversation.created_at),
    updatedAt: isoTime(conversation.updated_at),
  });
}

/**
 * A conversation with its latest message parts, oldest first. Staff see every
 * part; a customer-facing agent only the part types the customer saw
 * (CUSTOMER_VISIBLE_PARTS), so internal notes are never read out.
 */
function shapeConversation(conversation, names, { includeNotes }) {
  const source = conversation.source || {};
  const parts = (conversation.conversation_parts?.conversation_parts || [])
    .filter((p) => p.body && (includeNotes || CUSTOMER_VISIBLE_PARTS.has(p.part_type)))
    .slice(-MAX_PARTS)
    .map((p) =>
      compact({
        from:
          p.author?.type === "user" || p.author?.type === "lead" || p.author?.type === "contact"
            ? `customer${p.author?.name ? ` (${p.author.name})` : ""}`
            : p.author?.name || p.author?.type || null,
        kind:
          p.part_type === "note" ? "internal note" : p.part_type === "comment" ? null : p.part_type,
        text: truncate(htmlToText(p.body), MAX_PART_CHARS),
        at: isoTime(p.created_at),
      }),
    );
  return {
    ...shapeConversationSummary(conversation, names),
    firstMessage: truncate(htmlToText(source.body), MAX_PART_CHARS),
    startedBy: source.author?.name || source.author?.type || null,
    customers: (conversation.contacts?.contacts || []).map((c) =>
      compact({ id: c.id, email: c.email }),
    ),
    messages: parts,
  };
}

/** A contact's profile. Custom attributes are the team's own data (plan, risk flags…): staff only. */
function shapeContact(contact, { staff = false } = {}) {
  const location = contact.location || {};
  return compact({
    id: contact.id,
    name: contact.name,
    email: contact.email,
    phone: contact.phone,
    role: contact.role,
    externalId: contact.external_id,
    location: [location.city, location.region, location.country].filter(Boolean).join(", ") || null,
    // contact.tags / contact.companies are id+url references only; their names
    // would cost one request each, and no playbook step needs them.
    customAttributes:
      staff && contact.custom_attributes && Object.keys(contact.custom_attributes).length
        ? contact.custom_attributes
        : null,
    signedUpAt: isoTime(contact.signed_up_at),
    lastSeenAt: isoTime(contact.last_seen_at),
    createdAt: isoTime(contact.created_at),
  });
}

module.exports = {
  HAY_HANDOFF_TAG,
  UNVERIFIED_TAG,
  resetCache,
  currentAdmin,
  listTeams,
  listAdmins,
  cleanEmail,
  cleanPhone,
  searchContacts,
  byBestMatch,
  getContact,
  parseConversationId,
  getConversation,
  assertCanTouchConversation,
  resolveAssignee,
  resolveTags,
  tagConversation,
  nameLookups,
  statusSentence,
  shapeConversationSummary,
  shapeConversation,
  shapeContact,
};
