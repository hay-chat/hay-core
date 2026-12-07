/**
 * Help Scout look-ups the tools share: conversations by number, id or link;
 * inboxes ("mailboxes" in the API) and users by name; customers by email; and
 * the conversation shape the agent reads.
 *
 * @see https://developer.helpscout.com/mailbox-api/endpoints/conversations/list/
 * @see https://developer.helpscout.com/mailbox-api/endpoints/conversations/get/
 * @see https://developer.helpscout.com/mailbox-api/endpoints/conversations/threads/list/
 * @see https://developer.helpscout.com/mailbox-api/endpoints/inboxes/list/
 * @see https://developer.helpscout.com/mailbox-api/endpoints/users/list/
 * @see https://developer.helpscout.com/mailbox-api/endpoints/customers/search-v3/
 */

const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { assertRecordAccess, assertOwnsRecord } = require("@hay/plugin-sdk/identity");
const { hsGet } = require("./client");
const { compact, htmlToText, truncate, fold } = require("./format");

/** Tag every hand-off carries, so the team can build a view or workflow on it. */
const HANDOFF_TAG = "hay-handoff";
/** Added when nobody verified that the caller owns the email the conversation is opened for. */
const UNVERIFIED_TAG = "hay-identity-unverified";
const MAX_THREADS = 8;
const MAX_THREAD_CHARS = 1500;
const USER_PAGES = 5;

// ── Conversations ────────────────────────────────────────────────────────────

/**
 * What the agent passed as a conversation reference: a Help Scout link
 * (…/conversation/{id}/{number}), "#1234", "1234", or an internal id.
 */
function parseConversationRef(reference) {
  const raw = String(reference ?? "").trim();
  const link = raw.match(/\/conversation\/(\d+)/i);
  if (link) return { id: link[1] };
  const digits = raw.replace(/^#/, "").replace(/^(conversation|ticket|n[ºo°.]?)\s*#?/i, "").trim();
  if (/^\d+$/.test(digits)) return { number: digits };
  throw toolError(
    "BAD_INPUT",
    `"${raw}" is not a Help Scout conversation number. Ask for the number shown in the ` +
      "conversation's emails (e.g. #1234), or find it with helpscout_find_customer.",
  );
}

async function getConversation(id, { threads = false } = {}) {
  return hsGet(`/v2/conversations/${id}`, threads ? { embed: "threads" } : undefined);
}

/**
 * Resolve a reference to the full conversation. A bare number is first read as
 * the conversation number customers see, then as Help Scout's internal id.
 */
async function findConversation(reference, { threads = false } = {}) {
  const ref = parseConversationRef(reference);
  if (ref.id) return getConversationOrNotFound(ref.id, reference, { threads });

  const byNumber = await hsGet("/v2/conversations", { number: ref.number, status: "all" });
  const match = (byNumber?._embedded?.conversations || [])[0];
  if (match) return threads ? getConversation(match.id, { threads }) : match;
  return getConversationOrNotFound(ref.number, reference, { threads });
}

async function getConversationOrNotFound(id, reference, options) {
  try {
    return await getConversation(id, options);
  } catch (err) {
    if (!err?.notFound) throw err;
    throw toolError(
      "NOT_FOUND",
      `No Help Scout conversation matches ${String(reference).trim()}. Check the number with the ` +
        "customer, or look their conversations up with helpscout_find_customer.",
    );
  }
}

const conversationContact = (conversation) => ({
  emails: [conversation?.primaryCustomer?.email].filter(Boolean),
  phones: [],
});

/**
 * Only the conversation's own customer (or staff) may read it or add a note.
 * Core's verified customer is checked first; otherwise the email the customer
 * typed must match the conversation's customer.
 */
function assertConversationAccess(identity, conversation, customerEmail) {
  assertRecordAccess(identity, conversationContact(conversation), { email: customerEmail });
}

/**
 * Replies, assignment, tags and status: staff or the conversation's verified
 * customer only. A typed email is not enough: conversation numbers are
 * sequential and an email is easy to know.
 */
function assertConversationOwner(identity, conversation) {
  assertOwnsRecord(identity, conversationContact(conversation));
}

const personName = (p) => [p?.first, p?.last].filter(Boolean).join(" ").trim() || null;

/**
 * Thread types the customer saw. Notes, line items and forwards are internal,
 * and `phone` threads are the team's own call logs.
 */
const CUSTOMER_VISIBLE_THREADS = new Set(["customer", "message", "chat", "beaconchat"]);

function shapeThread(thread) {
  return compact({
    type: thread.type,
    from: thread.createdBy?.type === "customer" ? "customer" : personName(thread.createdBy) || "team",
    at: thread.createdAt,
    text: truncate(htmlToText(thread.body), MAX_THREAD_CHARS),
  });
}

/**
 * The fields a reply needs. Staff (the dashboard) also see internal notes, the
 * preview and the Help Scout link; a customer only sees what was sent to them.
 */
function shapeConversation(conversation, { staff, threads = false }) {
  const tags = (conversation.tags || []).map((t) => t.tag).filter(Boolean);
  const shaped = compact({
    id: conversation.id,
    number: conversation.number,
    subject: conversation.subject,
    status: conversation.status,
    mailboxId: conversation.mailboxId,
    assignee: conversation.assignee ? personName(conversation.assignee) || "a team" : "nobody",
    customer: compact({
      name: personName(conversation.primaryCustomer),
      email: conversation.primaryCustomer?.email,
    }),
    tags,
    createdAt: conversation.createdAt,
    closedAt: conversation.closedAt,
    lastUpdatedAt: conversation.userUpdatedAt,
    waitingSince: conversation.customerWaitingSince?.friendly,
    preview: staff ? conversation.preview : undefined,
    webUrl: staff ? conversation._links?.web?.href : undefined,
  });
  if (threads) {
    const all = conversation._embedded?.threads || [];
    const visible = staff
      ? all.filter((t) => t.type !== "lineitem")
      : all.filter(
          (t) => CUSTOMER_VISIBLE_THREADS.has(t.type) && (!t.state || t.state === "published"),
        );
    shaped.threads = visible.slice(0, MAX_THREADS).map(shapeThread);
    if (visible.length > MAX_THREADS) shaped.olderThreadsNotShown = visible.length - MAX_THREADS;
  }
  return shaped;
}

function conversationSummary(c) {
  const parts = [`Conversation #${c.number}${c.subject ? ` "${c.subject}"` : ""} is ${c.status}`];
  parts.push(c.assignee && c.assignee !== "nobody" ? `assigned to ${c.assignee}` : "unassigned");
  if (c.tags?.length) parts.push(`tags: ${c.tags.join(", ")}`);
  return `${parts.join(", ")}.`;
}

// ── Status ───────────────────────────────────────────────────────────────────

const STATUS_SYNONYMS = {
  active: ["active", "open", "opened", "reopen", "reopened", "unresolved", "new", "ativo", "aberto"],
  pending: ["pending", "waiting", "on hold", "hold", "awaiting", "pendente", "aguardando"],
  closed: [
    "closed",
    "close",
    "resolved",
    "resolve",
    "solved",
    "done",
    "complete",
    "completed",
    "fixed",
    "fechado",
    "resolvido",
  ],
};

/** Map what the agent said onto Help Scout's active | pending | closed. */
function normaliseStatus(value) {
  const folded = fold(value).replace(/[_-]+/g, " ");
  for (const [status, words] of Object.entries(STATUS_SYNONYMS)) {
    if (words.includes(folded)) return status;
  }
  throw toolError(
    "BAD_INPUT",
    `"${value}" is not a conversation status. Use active (open), pending (waiting) or closed.`,
  );
}

// ── Inboxes ──────────────────────────────────────────────────────────────────

async function listMailboxes() {
  const body = await hsGet("/v2/mailboxes");
  return (body?._embedded?.mailboxes || []).map((m) =>
    compact({ id: m.id, name: m.name, email: m.email }),
  );
}

/**
 * The inbox a hand-off goes to: the one asked for (id or name, matched
 * leniently), else the configured default, else the only inbox there is.
 */
async function resolveMailbox(asked) {
  const wanted = String(asked ?? "").trim() || (process.env.HELPSCOUT_DEFAULT_MAILBOX || "").trim();
  const mailboxes = await listMailboxes();
  if (!mailboxes.length) {
    throw toolError(
      "PRECONDITION",
      "The connected Help Scout user has no inbox they can access, so nothing can be created.",
    );
  }
  if (!wanted) {
    if (mailboxes.length === 1) return mailboxes[0];
    throw toolError(
      "PRECONDITION",
      "This Help Scout account has several inboxes and no default is set. Pass the inbox name " +
        "(one of: " +
        mailboxes.map((m) => m.name).join(", ") +
        ").",
      { details: { matches: mailboxes } },
    );
  }
  const byId = mailboxes.find((m) => String(m.id) === wanted);
  if (byId) return byId;
  const key = fold(wanted);
  const exact = mailboxes.filter((m) => fold(m.name) === key || fold(m.email) === key);
  if (exact.length === 1) return exact[0];
  const partial = mailboxes.filter((m) => fold(m.name).includes(key));
  if (partial.length === 1) return partial[0];
  throw toolError(
    partial.length ? "PRECONDITION" : "NOT_FOUND",
    partial.length
      ? `Several Help Scout inboxes match "${wanted}": ${partial.map((m) => m.name).join(", ")}. ` +
          "Pass the exact name."
      : `No Help Scout inbox matches "${wanted}". Inboxes: ${mailboxes.map((m) => m.name).join(", ")}.`,
    { details: { matches: partial.length ? partial : mailboxes } },
  );
}

// ── Users ────────────────────────────────────────────────────────────────────

/** A teammate's name; `user <id>` when they have none (never their email). */
const userName = (u) => [u.firstName, u.lastName].filter(Boolean).join(" ").trim() || `user ${u.id}`;

/**
 * The person (or team) to assign: a numeric user/team id, a user's email
 * (exact) or a user's name (full or first name, accents and case ignored).
 * Teammates' emails are listed among ambiguous matches for staff only.
 */
async function resolveAssignee(asked, { staff = false } = {}) {
  const wanted = String(asked ?? "").trim();
  if (/^\d+$/.test(wanted)) return { id: Number(wanted), name: `user or team ${wanted}` };

  if (wanted.includes("@")) {
    const body = await hsGet("/v2/users", { email: wanted });
    const user = (body?._embedded?.users || [])[0];
    if (!user) {
      throw toolError("NOT_FOUND", `No Help Scout user has the email ${wanted}.`);
    }
    return { id: user.id, name: userName(user) };
  }

  const users = [];
  for (let page = 1; page <= USER_PAGES; page += 1) {
    const body = await hsGet("/v2/users", { page });
    users.push(...(body?._embedded?.users || []));
    if (!body?.page || page >= body.page.totalPages) break;
  }
  const key = fold(wanted);
  const full = users.filter((u) => fold(userName(u)) === key);
  const first = users.filter((u) => fold(u.firstName) === key);
  const partial = users.filter((u) => fold(userName(u)).includes(key));
  const matches = [full, first, partial].find((list) => list.length) || [];
  if (matches.length === 1) return { id: matches[0].id, name: userName(matches[0]) };
  const candidates = matches.map((u) =>
    compact({ id: u.id, name: userName(u), email: staff ? u.email : undefined }),
  );
  throw toolError(
    matches.length ? "PRECONDITION" : "NOT_FOUND",
    matches.length
      ? `Several Help Scout users match "${wanted}": ${candidates.map((c) => c.name).join(", ")}. ` +
          (staff ? "Pass their email instead." : "Ask which one is meant and pass their id.")
      : `No Help Scout user matches "${wanted}". Pass the teammate's email or user id.`,
    { details: { matches: candidates } },
  );
}

// ── Customers ────────────────────────────────────────────────────────────────

/**
 * Customers whose email is exactly this one (v3 search matches the whole
 * address, case-insensitively). Syntax as documented: `email:(a@b.com)`.
 * cleanEmail already refused parentheses, quotes and spaces in the address.
 */
async function searchCustomersByEmail(email) {
  const body = await hsGet("/v3/customers/search", { query: `email:(${email})` });
  return body?._embedded?.customers || [];
}

/** Trim and sanity-check an email the agent passed (`z.string().email()` is too strict on input). */
function cleanEmail(value, label = "email") {
  const email = String(value ?? "").trim().replace(/^mailto:/i, "");
  if (!/^[^\s@()<>",;]+@[^\s@()<>",;]+\.[^\s@()<>",;]+$/.test(email)) {
    throw toolError("BAD_INPUT", `"${value}" is not a valid ${label}. Ask the customer for it again.`);
  }
  return email;
}

module.exports = {
  HANDOFF_TAG,
  UNVERIFIED_TAG,
  parseConversationRef,
  getConversation,
  findConversation,
  assertConversationAccess,
  assertConversationOwner,
  shapeConversation,
  conversationSummary,
  normaliseStatus,
  listMailboxes,
  resolveMailbox,
  resolveAssignee,
  searchCustomersByEmail,
  cleanEmail,
  personName,
};
