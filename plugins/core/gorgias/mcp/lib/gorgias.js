/**
 * Gorgias lookups and the shapes the tools return. Each helper resolves what a
 * customer or an agent can say (an email, "#1234", a team or agent name) into
 * the Gorgias record, so no tool asks the model for an internal id.
 *
 * @see https://developers.gorgias.com/reference/list-customers
 * @see https://developers.gorgias.com/reference/get-ticket
 * @see https://developers.gorgias.com/reference/get-user (id 0 = the caller)
 */

const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { matchIdentity, ownsRecord } = require("@hay/plugin-sdk/identity");
const { gorgias, baseUrl } = require("./client");
const { compact, clip } = require("./format");

const EMAIL = /^[^\s@()<>]+@[^\s@()<>]+\.[^\s@()<>]+$/;

/** Lower-case, trimmed email, or null when it is not one. */
function normalizeEmail(value) {
  if (typeof value !== "string") return null;
  const email = value
    .trim()
    .replace(/^mailto:/i, "")
    .toLowerCase();
  return EMAIL.test(email) ? email : null;
}

/** Case- and accent-insensitive form for name matching. */
function fold(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

/** 1234, "1234", "#1234", "ticket 1234" or a helpdesk link → 1234. */
function parseTicketId(value) {
  const match = String(value ?? "").match(/(\d{1,12})\D*$/);
  const id = match ? Number(match[1]) : NaN;
  if (!Number.isInteger(id) || id <= 0) {
    throw toolError(
      "BAD_INPUT",
      "Give the Gorgias ticket number (for example 1234 or #1234). gorgias_find_customer lists a customer's tickets.",
    );
  }
  return id;
}

function ticketUrl(id) {
  // TODO(verify): the helpdesk URL shape (/app/ticket/<id>) is not in the API docs.
  return `${baseUrl()}/app/ticket/${id}`;
}

// ---------------------------------------------------------------------------
// Customers
// ---------------------------------------------------------------------------

/**
 * The customer with this email: the primary email first, then any of their
 * email channels (customers often write from a second address).
 * TODO(verify): channel_type/channel_address match secondary emails exactly.
 */
async function findCustomerByEmail(email) {
  const primary = await gorgias("GET", "/api/customers", { query: { email, limit: 2 } });
  const byPrimary = list(primary);
  if (byPrimary.length) return byPrimary[0];
  const byChannel = await gorgias("GET", "/api/customers", {
    query: { channel_type: "email", channel_address: email, limit: 2 },
  });
  return list(byChannel)[0] || null;
}

function list(page) {
  return Array.isArray(page?.data) ? page.data : [];
}

/** Every email and phone Gorgias knows for a customer. */
function customerContact(customer) {
  const channels = Array.isArray(customer?.channels) ? customer.channels : [];
  const of = (type) =>
    channels.filter((c) => c && c.type === type && c.address).map((c) => String(c.address));
  const emails = [customer?.email, ...of("email")]
    .filter(Boolean)
    .map((e) => String(e).toLowerCase());
  return { emails: [...new Set(emails)], phones: [...new Set(of("phone"))] };
}

function customerName(customer) {
  if (!customer) return null;
  return (
    customer.name ||
    [customer.firstname, customer.lastname].filter(Boolean).join(" ") ||
    customer.email ||
    null
  );
}

function summarizeCustomer(customer) {
  const { emails, phones } = customerContact(customer);
  return compact({
    id: customer.id,
    name: customerName(customer),
    email: customer.email || emails[0] || null,
    otherEmails: emails.filter((e) => e !== String(customer.email || "").toLowerCase()),
    phones,
    language: customer.language,
    timezone: customer.timezone,
    note: clip(customer.note, 500),
    customerSince: customer.created_datetime,
  });
}

// ---------------------------------------------------------------------------
// Tickets
// ---------------------------------------------------------------------------

function personName(person) {
  if (!person) return null;
  return (
    person.name ||
    [person.firstname, person.lastname].filter(Boolean).join(" ") ||
    person.email ||
    null
  );
}

/** Gorgias keeps snoozed tickets closed with a snooze_datetime in the future. */
function ticketState(ticket) {
  const snoozed = ticket.snooze_datetime && Date.parse(ticket.snooze_datetime) > Date.now();
  if (snoozed) return "snoozed";
  return ticket.status === "closed" ? "closed" : "open";
}

function summarizeTicket(ticket) {
  const tags = Array.isArray(ticket.tags)
    ? ticket.tags.map((t) => t && t.name).filter(Boolean)
    : [];
  return compact({
    id: ticket.id,
    subject: ticket.subject,
    status: ticketState(ticket),
    snoozedUntil: ticketState(ticket) === "snoozed" ? ticket.snooze_datetime : null,
    channel: ticket.channel,
    priority: ticket.priority,
    assignedAgent: personName(ticket.assignee_user),
    assignedTeam: ticket.assignee_team
      ? ticket.assignee_team.name || `team ${ticket.assignee_team.id}`
      : null,
    tags,
    createdAt: ticket.created_datetime,
    lastMessageAt: ticket.last_message_datetime,
    lastCustomerMessageAt: ticket.last_received_message_datetime,
    closedAt: ticket.status === "closed" ? ticket.closed_datetime : null,
    url: ticketUrl(ticket.id),
  });
}

function isInternalNote(message) {
  return message.public === false || message.channel === "internal-note";
}

/** One message as the agent reads it; long bodies are cut. */
function summarizeMessage(message) {
  return compact({
    at: message.sent_datetime || message.created_datetime,
    kind: isInternalNote(message)
      ? "internal_note"
      : message.from_agent
        ? "agent_reply"
        : "customer_message",
    author: personName(message.sender),
    channel: message.channel,
    text: clip(message.stripped_text || message.body_text, 1500),
  });
}

async function loadTicket(ticketId) {
  try {
    return await gorgias("GET", `/api/tickets/${ticketId}`);
  } catch (err) {
    if (err.status === 404) {
      throw toolError(
        "NOT_FOUND",
        `There is no Gorgias ticket #${ticketId}. Check the number with the customer, or list their tickets with gorgias_find_customer.`,
      );
    }
    throw err;
  }
}

/**
 * Does the ticket's customer pass `check` (an identity match on emails/phones)?
 * The ticket embeds the primary email only; the full customer (other emails,
 * phones) is read only when that is not enough.
 */
async function ticketCustomerMatches(ticket, check) {
  const customer = ticket.customer || null;
  if (!customer) return false;
  if (check(customerContact(customer))) return true;
  if (Array.isArray(customer.channels) || !customer.id) return false;
  const full = await gorgias("GET", `/api/customers/${customer.id}`);
  return check(customerContact({ ...full, email: full?.email || customer.email }));
}

const NOT_VERIFIED_WRITE =
  "This conversation's customer is not verified. Ask for the email address on the ticket and pass it as customer_email.";
const NOT_THEIR_TICKET =
  "That ticket belongs to a different customer. Only the customer's own tickets can be changed. Check the ticket number with them.";

/**
 * May this caller act on this ticket? Same rule as the SDK's assertRecordAccess:
 * staff may; so may the verified customer when the ticket's customer has their
 * email or phone; otherwise the email the customer gave (customer_email) must be
 * the ticket customer's. Errors never echo the ticket's contact details.
 */
async function assertTicketAccess(identity, ticket, givenEmail) {
  if (identity.trust === "staff") return;
  if (
    identity.trust === "verified" &&
    (await ticketCustomerMatches(ticket, (c) => ownsRecord(identity, c)))
  ) {
    return;
  }
  const email = normalizeEmail(givenEmail);
  if (!email) {
    throw toolError(
      "PRECONDITION",
      identity.trust === "verified" ? NOT_THEIR_TICKET : NOT_VERIFIED_WRITE,
    );
  }
  if (!(await ticketCustomerMatches(ticket, (c) => matchIdentity(c, { email }) !== null))) {
    throw toolError("PRECONDITION", NOT_THEIR_TICKET);
  }
}

// ---------------------------------------------------------------------------
// The connected user, agents and teams
// ---------------------------------------------------------------------------

let me = null;

/** The Gorgias user the credentials belong to; notes and replies are written as them. */
async function currentUser() {
  if (!me) {
    me = gorgias("GET", "/api/users/0").catch((err) => {
      me = null;
      throw err;
    });
  }
  return me;
}

/** Test hook: forget the cached user. */
function resetCurrentUser() {
  me = null;
}

/**
 * Pick one record by name (or email for agents): exact match first, then a
 * unique partial match. Ambiguity and no match are errors that list the options.
 */
function pickByName(records, wanted, { kind, label, nextTool }) {
  const needle = fold(wanted);
  const exact = records.filter((r) => label(r).some((l) => fold(l) === needle));
  if (exact.length === 1) return exact[0];
  const partial = exact.length
    ? exact
    : records.filter((r) => label(r).some((l) => fold(l).includes(needle)));
  if (partial.length === 1) return partial[0];
  const names = (partial.length ? partial : records).slice(0, 15).map((r) => label(r)[0]);
  if (partial.length > 1) {
    throw toolError(
      "BAD_INPUT",
      `Several ${kind}s match "${wanted}": ${names.join(", ")}. Say which one.`,
      {
        details: { matches: names },
      },
    );
  }
  throw toolError(
    "NOT_FOUND",
    `No ${kind} called "${wanted}" in Gorgias.${names.length ? ` Known ${kind}s: ${names.join(", ")}.` : ""} ${nextTool}`,
    { details: { known: names } },
  );
}

async function listTeams() {
  // TODO: follow meta.next_cursor for accounts with more than 100 teams.
  return list(await gorgias("GET", "/api/teams", { query: { limit: 100, order_by: "name:asc" } }));
}

async function resolveTeam(name) {
  return pickByName(await listTeams(), name, {
    kind: "team",
    label: (t) => [t.name],
    nextTool: "gorgias_list_teams_and_agents lists them.",
  });
}

/** An agent by name or email; Gorgias' `search` matches either. Deactivated users are skipped. */
async function resolveAgent(nameOrEmail) {
  const users = list(
    await gorgias("GET", "/api/users", {
      query: { search: String(nameOrEmail).trim(), limit: 20 },
    }),
  ).filter((u) => u.active !== false);
  return pickByName(users, nameOrEmail, {
    kind: "agent",
    label: (u) => [personName(u), u.email].filter(Boolean),
    nextTool: "gorgias_list_teams_and_agents lists them.",
  });
}

module.exports = {
  normalizeEmail,
  fold,
  parseTicketId,
  ticketUrl,
  findCustomerByEmail,
  customerContact,
  customerName,
  summarizeCustomer,
  personName,
  ticketState,
  summarizeTicket,
  summarizeMessage,
  isInternalNote,
  loadTicket,
  ticketCustomerMatches,
  assertTicketAccess,
  currentUser,
  resetCurrentUser,
  listTeams,
  resolveTeam,
  resolveAgent,
  list,
};
