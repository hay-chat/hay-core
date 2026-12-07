/**
 * Freshdesk domain helpers shared by the tools: the fixed status/priority
 * values, contact and ticket lookups, and the shapes the agent sees.
 *
 * Status and priority values: https://developers.freshdesk.com/api/#ticket_properties
 *   Status   2 Open, 3 Pending, 4 Resolved, 5 Closed (accounts may add custom ones > 5)
 *   Priority 1 Low, 2 Medium, 3 High, 4 Urgent
 *   Source   7 Chat
 */

const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { assertRecordAccess, assertOwnsRecord, digits } = require("@hay/plugin-sdk/identity");
const { fdApi } = require("./client");
const { norm, matchByName, htmlToText, truncate } = require("./format");

/** Every ticket Hay.chat raises carries this tag, so the team can build views and automations on it. */
const HAY_TICKET_TAG = "hay_chat_handoff";
/** Added when nobody verified who the chat customer is: the email/phone on the ticket was only typed. */
const UNVERIFIED_TAG = "hay_identity_unverified";

const SOURCE_CHAT = 7;

const STATUS_NAMES = { 2: "open", 3: "pending", 4: "resolved", 5: "closed" };
const PRIORITY_NAMES = { 1: "low", 2: "medium", 3: "high", 4: "urgent" };

/** Words people use for each status (English and Portuguese). First hit wins. */
const STATUS_WORDS = [
  [2, ["open", "reopen", "re open", "new", "aberto", "abrir", "reabrir"]],
  [3, ["pending", "waiting", "on hold", "hold", "pendente", "aguardando"]],
  [4, ["resolved", "solved", "done", "fixed", "resolvido", "solucionado"]],
  [5, ["closed", "close", "fechado", "fechar", "encerrado"]],
];
const PRIORITY_WORDS = [
  [4, ["urgent", "urgente", "critical", "critico"]],
  [3, ["high", "alta", "alto"]],
  [2, ["medium", "normal", "media", "medio"]],
  [1, ["low", "baixa", "baixo"]],
];

function fromWords(table, value, label) {
  const raw = String(value ?? "").trim();
  const names = label === "status" ? STATUS_NAMES : PRIORITY_NAMES;
  // A number is taken as is for status (accounts can add custom statuses above 5).
  if (/^\d+$/.test(raw) && (label === "status" ? Number(raw) >= 2 : names[raw])) {
    return Number(raw);
  }
  const q = norm(raw);
  for (const [code, words] of table) {
    if (words.includes(q)) return code;
  }
  const allowed = table.map(([code]) => names[code]);
  throw toolError("BAD_INPUT", `Unknown ${label} "${raw}". Use one of: ${allowed.join(", ")}.`);
}

const parseStatus = (value) => fromWords(STATUS_WORDS, value, "status");
const parsePriority = (value) => fromWords(PRIORITY_WORDS, value, "priority");

const statusName = (code) => STATUS_NAMES[code] || `custom status ${code}`;
const priorityName = (code) => PRIORITY_NAMES[code] || `priority ${code}`;

/** "#123", "ticket 123" or 123 → 123. */
function parseTicketId(value) {
  const match = String(value ?? "").match(/\d+/);
  if (!match) throw toolError("BAD_INPUT", "Give the ticket number, e.g. 123 or #123.");
  return Number(match[0]);
}

/** Tags from a list or a comma/space separated string, lowercased and de-duplicated. */
function splitTags(value) {
  const raw = Array.isArray(value) ? value : String(value ?? "").split(/[\s,]+/);
  return [...new Set(raw.map((tag) => String(tag).trim()).filter(Boolean))];
}

// ─────────────────────────────── contacts ───────────────────────────────

function shapeContact(contact) {
  return {
    id: contact.id,
    name: contact.name ?? null,
    email: contact.email ?? null,
    otherEmails: contact.other_emails?.length ? contact.other_emails : undefined,
    phone: contact.phone ?? null,
    mobile: contact.mobile ?? null,
    companyId: contact.company_id ?? null,
    jobTitle: contact.job_title ?? undefined,
    language: contact.language ?? undefined,
    timeZone: contact.time_zone ?? undefined,
    tags: contact.tags?.length ? contact.tags : undefined,
    verified: contact.active ?? undefined,
    createdAt: contact.created_at ?? undefined,
  };
}

/**
 * Contacts by email (exact) or phone. Freshdesk stores phone numbers as typed
 * and filters `phone` and `mobile` by exact value, so the number is tried as
 * given and as digits only, against both fields.
 * Docs: https://developers.freshdesk.com/api/#list_all_contacts
 */
async function findContacts({ email, phone }) {
  if (email) {
    const res = await fdApi("GET", "/contacts", { query: { email: email.trim().toLowerCase() } });
    const found = Array.isArray(res) ? res : [];
    if (found.length || !phone) return found;
  }
  if (!phone) return [];
  const variants = [...new Set([String(phone).trim(), digits(phone)])].filter(Boolean);
  const queries = [];
  for (const value of variants) {
    queries.push(fdApi("GET", "/contacts", { query: { phone: value } }));
    queries.push(fdApi("GET", "/contacts", { query: { mobile: value } }));
  }
  const byId = new Map();
  for (const res of await Promise.all(queries)) {
    for (const contact of Array.isArray(res) ? res : []) byId.set(contact.id, contact);
  }
  return [...byId.values()];
}

// ─────────────────────────────── tickets ───────────────────────────────

function summarizeTicket(ticket) {
  return {
    id: ticket.id,
    subject: ticket.subject ?? null,
    status: statusName(ticket.status),
    priority: priorityName(ticket.priority),
    createdAt: ticket.created_at ?? null,
    updatedAt: ticket.updated_at ?? null,
  };
}

/** The ticket list endpoint returns the last 30 days unless `updated_since` is set. */
const RECENT_TICKETS_WINDOW_DAYS = 365;

/**
 * A contact's most recently updated tickets.
 * Docs: https://developers.freshdesk.com/api/#list_all_tickets
 */
async function recentTickets(contactId, limit = 5) {
  const since = new Date(Date.now() - RECENT_TICKETS_WINDOW_DAYS * 86400000).toISOString();
  const res = await fdApi("GET", "/tickets", {
    query: {
      requester_id: contactId,
      updated_since: since.replace(/\.\d{3}Z$/, "Z"),
      order_by: "updated_at",
      order_type: "desc",
      per_page: limit,
    },
  });
  return (Array.isArray(res) ? res : []).map(summarizeTicket);
}

/**
 * A ticket with its requester, or a NOT_FOUND the agent can act on.
 * Docs: https://developers.freshdesk.com/api/#view_a_ticket (include=requester)
 */
async function fetchTicket(ticketId) {
  const id = parseTicketId(ticketId);
  try {
    return await fdApi("GET", `/tickets/${id}`, { query: { include: "requester" } });
  } catch (err) {
    if (err?.code === "NOT_FOUND") {
      throw toolError(
        "NOT_FOUND",
        `There is no ticket #${id} in Freshdesk. Ask the customer to check the number, or look ` +
          "their tickets up with freshdesk_find_contact.",
      );
    }
    throw err;
  }
}

function requesterContact(ticket) {
  const requester = ticket.requester || {};
  return {
    emails: [requester.email].filter(Boolean),
    phones: [requester.phone, requester.mobile].filter(Boolean),
  };
}

/**
 * Load a ticket and check the caller may add a private note to it: staff, the
 * verified customer who requested it, or someone who gave the requester's
 * email/phone (see @hay/plugin-sdk/identity).
 */
async function loadTicket(ticketId, identity, given = {}) {
  const ticket = await fetchTicket(ticketId);
  assertRecordAccess(identity, requesterContact(ticket), {
    email: given.email,
    phone: given.phone,
  });
  return ticket;
}

/**
 * Load a ticket only staff or its verified requester may read or change.
 * A typed email/phone is not enough here: ticket numbers are sequential and
 * an email is easy to know, so reading the thread, replying, reassigning or
 * changing the status needs the customer core verified.
 */
async function loadOwnTicket(ticketId, identity) {
  const ticket = await fetchTicket(ticketId);
  assertOwnsRecord(identity, requesterContact(ticket));
  return ticket;
}

/** Conversations per page (Freshdesk's maximum) and how many pages a ticket is read for. */
const CONVERSATIONS_PER_PAGE = 100;
const MAX_CONVERSATION_PAGES = 10;

/**
 * The newest `keep` public entries of a ticket's conversation and how many
 * private notes it has. Freshdesk lists conversations oldest first, a page at
 * a time, so every page is read (up to MAX_CONVERSATION_PAGES) to reach the latest.
 * Docs: https://developers.freshdesk.com/api/#conversations and #pagination (page, per_page ≤ 100)
 */
async function latestConversations(ticketId, keep = 5) {
  let latest = [];
  let privateNotes = 0;
  for (let page = 1; page <= MAX_CONVERSATION_PAGES; page += 1) {
    const res = await fdApi("GET", `/tickets/${ticketId}/conversations`, {
      query: { page, per_page: CONVERSATIONS_PER_PAGE },
    });
    const entries = Array.isArray(res) ? res : [];
    privateNotes += entries.filter((c) => c.private).length;
    latest = [...latest, ...entries.filter((c) => !c.private)].slice(-keep);
    if (entries.length < CONVERSATIONS_PER_PAGE) break;
  }
  return { latest, privateNotes };
}

// ───────────────────────────── agents & groups ─────────────────────────────

function candidatesError(kind, query, candidates, describe) {
  if (!candidates.length) {
    return toolError(
      "NOT_FOUND",
      `No ${kind} in Freshdesk matches "${query}". Ask which ${kind} to use, or leave it out.`,
    );
  }
  return toolError(
    "BAD_INPUT",
    `"${query}" matches more than one ${kind}. Ask which one is meant and call again with its id.`,
    { details: { matches: candidates.slice(0, 10).map(describe) } },
  );
}

/**
 * An agent by id, email or name.
 * Docs: https://developers.freshdesk.com/api/#list_all_agents (filter by email)
 */
async function resolveAgent(query) {
  const q = String(query).trim();
  // Ids and names only: the candidates reach the customer-facing model.
  const describe = (a) => ({ id: a.id, name: a.contact?.name ?? `agent ${a.id}` });
  if (q.includes("@")) {
    const res = await fdApi("GET", "/agents", { query: { email: q.toLowerCase() } });
    const found = Array.isArray(res) ? res : [];
    if (found.length === 1) return found[0];
    throw candidatesError("agent", q, found, describe);
  }
  const res = await fdApi("GET", "/agents", { query: { per_page: 100 } });
  const agents = Array.isArray(res) ? res : [];
  const { match, candidates } = matchByName(agents, q, (a) => [a.contact?.name, a.contact?.email]);
  if (match) return match;
  throw candidatesError("agent", q, candidates, describe);
}

/**
 * A group by id or name.
 * Docs: https://developers.freshdesk.com/api/#list_all_groups
 */
async function resolveGroup(query) {
  const q = String(query).trim();
  const res = await fdApi("GET", "/groups", { query: { per_page: 100 } });
  const groups = Array.isArray(res) ? res : [];
  const { match, candidates } = matchByName(groups, q, (g) => [g.name]);
  if (match) return match;
  throw candidatesError("group", q, candidates, (g) => ({ id: g.id, name: g.name }));
}

module.exports = {
  HAY_TICKET_TAG,
  UNVERIFIED_TAG,
  SOURCE_CHAT,
  parseStatus,
  parsePriority,
  statusName,
  priorityName,
  parseTicketId,
  splitTags,
  shapeContact,
  findContacts,
  summarizeTicket,
  recentTickets,
  loadTicket,
  loadOwnTicket,
  latestConversations,
  resolveAgent,
  resolveGroup,
  htmlToText,
  truncate,
};
