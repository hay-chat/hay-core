/**
 * Movidesk domain helpers shared by the tools: people and ticket lookups, the
 * caller checks, and the shapes the agent sees.
 *
 * Docs: https://atendimento.movidesk.com/kb/article/256/movidesk-ticket-api
 *       https://atendimento.movidesk.com/kb/en/article/189/movidesk-api-people
 *   Ticket `type`      1 internal, 2 public
 *   Action `type`      1 internal (team only), 2 public
 *   `baseStatus`       New, InAttendance, Stopped, Canceled, Resolved, Closed
 *   Person `personType` 1 person, 2 company, 4 department
 *   Person `profileType` 1 agent, 2 client, 3 agent and client
 *   GET /tickets only covers tickets updated in the last 90 days (older ones
 *   live under /tickets/past).
 */

const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { ownsRecord, NOT_VERIFIED } = require("@hay/plugin-sdk/identity");
const { mdApi } = require("./client");

/** Every ticket Hay.chat raises carries this tag, so the team can build views and triggers on it. */
const HAY_TICKET_TAG = "hay_chat_handoff";
/** Added when nobody verified who the chat customer is: the email/phone on the ticket was only typed. */
const UNVERIFIED_TAG = "hay_identity_unverified";

const TICKET_PUBLIC = 2;
const ACTION_INTERNAL = 1;
const ACTION_PUBLIC = 2;
const PERSON = 1;
const PROFILE_AGENT = 1;
const PROFILE_CLIENT = 2;

const BASE_STATUS_NAMES = {
  New: "new",
  InAttendance: "in progress",
  Stopped: "on hold",
  Canceled: "canceled",
  Resolved: "resolved",
  Closed: "closed",
};

const statusName = (ticket) =>
  BASE_STATUS_NAMES[ticket.baseStatus] || String(ticket.status || ticket.baseStatus || "unknown");

/** The Movidesk agent (person id) Hay.chat writes as, injected by the worker. */
function agentId() {
  const id = (process.env.MOVIDESK_AGENT_ID || "").trim();
  if (!id) {
    throw toolError("INTERNAL", "The Movidesk connection has no agent to write as.");
  }
  return id;
}

/** "#123", "ticket 123" or 123 → "123". */
function parseTicketId(value) {
  const match = String(value ?? "").match(/\d+/);
  if (!match) throw toolError("BAD_INPUT", "Give the ticket number, e.g. 123 or #123.");
  return String(Number(match[0]));
}

const EMAIL_SHAPE = /^[^\s@()]+@[^\s@()']+\.[^\s@()']+$/;

/** A trimmed, lowercased email, or a BAD_INPUT the agent can act on. */
function cleanEmail(value) {
  const email = String(value ?? "")
    .trim()
    .toLowerCase();
  if (!EMAIL_SHAPE.test(email)) {
    throw toolError(
      "BAD_INPUT",
      "That does not look like an email address. Ask the customer again.",
    );
  }
  return email;
}

/** An OData string literal: single quotes doubled. */
const odataString = (value) => `'${String(value).replace(/'/g, "''")}'`;

const list = (value) => (Array.isArray(value) ? value : value ? [value] : []);

// ─────────────────────────────── people ───────────────────────────────

const isClient = (person) => person.profileType !== PROFILE_AGENT;

/**
 * People whose email is this one. Docs (People API) filter example:
 * `$filter=Emails/any(e: e/email eq 'email@movidesk.com')`.
 */
async function findPeopleByEmail(email) {
  const res = await mdApi("GET", "/persons", {
    query: { $filter: `Emails/any(e: e/email eq ${odataString(email)})`, $top: 10 },
  });
  return list(res);
}

function shapePerson(person) {
  return {
    id: person.id,
    name: person.businessName ?? null,
    emails: list(person.emails)
      .map((e) => e?.email)
      .filter(Boolean),
    phones: list(person.contacts)
      .map((c) => c?.contact)
      .filter(Boolean),
    organizations: list(person.relationships)
      .map((r) => r?.name)
      .filter(Boolean),
    active: person.isActive ?? undefined,
  };
}

/** The id Movidesk returns for a POST: a bare number/string, or an object with `id`. */
function idFrom(created) {
  if (created && typeof created === "object" && created.id !== undefined) return String(created.id);
  if (typeof created === "number" || (typeof created === "string" && created)) {
    return String(created);
  }
  return null;
}

/**
 * The client person a new ticket is filed under: the existing client with
 * this email, or a new person (Movidesk tickets need a registered client).
 * Only `{ id, personType, profileType }` comes back, so nothing about an
 * existing person reaches the caller.
 * Docs: People API POST /persons (isActive, personType, profileType,
 * businessName required; emails[] / contacts[] with a type and isDefault).
 */
async function findOrCreateClient({ email, phone, name }) {
  if (email) {
    const existing = (await findPeopleByEmail(email)).find(isClient);
    if (existing) {
      return {
        id: String(existing.id),
        personType: existing.personType ?? PERSON,
        profileType: existing.profileType ?? PROFILE_CLIENT,
      };
    }
  }
  const person = {
    isActive: true,
    personType: PERSON,
    profileType: PROFILE_CLIENT,
    businessName: (name || email || phone).slice(0, 128),
  };
  if (email) person.emails = [{ emailType: "Profissional", email, isDefault: true }];
  if (phone)
    person.contacts = [{ contactType: "Telefone celular", contact: phone, isDefault: true }];
  const id = idFrom(await mdApi("POST", "/persons", { body: person }));
  if (!id) {
    throw toolError(
      "OUTCOME_UNKNOWN",
      "Movidesk did not confirm the customer record, so no ticket was opened. Hand off to the team.",
    );
  }
  return { id, personType: PERSON, profileType: PROFILE_CLIENT };
}

// ─────────────────────────────── tickets ───────────────────────────────

function summarizeTicket(ticket) {
  return {
    id: ticket.id,
    subject: ticket.subject ?? null,
    status: statusName(ticket),
    createdAt: ticket.createdDate ?? null,
    updatedAt: ticket.lastUpdate ?? null,
  };
}

/**
 * A client's most recently updated tickets (last 90 days). Docs filter
 * example: `$filter=clients/any(client: client/id eq '1')`; `$select` is
 * required when listing.
 */
async function recentTickets(personId, limit = 5) {
  const res = await mdApi("GET", "/tickets", {
    query: {
      $select: "id,subject,status,baseStatus,createdDate,lastUpdate",
      $filter: `clients/any(client: client/id eq ${odataString(personId)})`,
      $orderby: "lastUpdate desc",
      $top: limit,
    },
  });
  return list(res).map(summarizeTicket);
}

/** A ticket by number (GET /tickets?id=), or a NOT_FOUND the agent can act on. */
async function fetchTicket(ticketId) {
  const id = parseTicketId(ticketId);
  const notFound = () =>
    toolError(
      "NOT_FOUND",
      `There is no ticket #${id} in Movidesk updated in the last 90 days. Ask the customer to ` +
        "check the number, or look their tickets up with movidesk_find_customer.",
    );
  let res;
  try {
    res = await mdApi("GET", "/tickets", { query: { id } });
  } catch (err) {
    if (err?.code === "NOT_FOUND") throw notFound();
    throw err;
  }
  const ticket = list(res)[0];
  if (!ticket || typeof ticket !== "object" || ticket.id === undefined) throw notFound();
  return ticket;
}

/** The emails/phones of the ticket's clients (read-only fields on `clients[n]`). */
function ticketContacts(ticket) {
  const clients = list(ticket.clients);
  return {
    emails: clients.map((c) => c?.email).filter(Boolean),
    phones: clients.map((c) => c?.phone).filter(Boolean),
  };
}

/**
 * Load a ticket only staff or one of its verified clients may read or change.
 * A typed email/phone is never enough: ticket numbers are sequential and an
 * email is easy to know.
 */
async function loadOwnTicket(ticketId, identity) {
  // Refuse an unverified caller before spending a request (10 per minute).
  if (identity.trust === "none") throw toolError("PRECONDITION", NOT_VERIFIED);
  if (identity.trust === "staff") return fetchTicket(ticketId);
  // A verified customer gets the same answer for a ticket that does not exist
  // and one that is not theirs, so ticket numbers cannot be probed.
  const notTheirs = () =>
    toolError(
      "NOT_FOUND",
      `The customer has no ticket #${parseTicketId(ticketId)} updated in the last 90 days. ` +
        "Do not say whether that ticket exists. Look their tickets up with " +
        "movidesk_find_customer, or hand off.",
    );
  let ticket;
  try {
    ticket = await fetchTicket(ticketId);
  } catch (err) {
    if (err?.code === "NOT_FOUND") throw notTheirs();
    throw err;
  }
  if (!ownsRecord(identity, ticketContacts(ticket))) throw notTheirs();
  return ticket;
}

/** The newest public, non-deleted actions, written for the customer (no staff details). */
function latestPublicActions(ticket, keep = 5) {
  const clientIds = new Set(list(ticket.clients).map((c) => String(c?.id)));
  return list(ticket.actions)
    .filter((a) => a && a.type === ACTION_PUBLIC && !a.isDeleted)
    .sort((a, b) => String(a.createdDate ?? "").localeCompare(String(b.createdDate ?? "")))
    .slice(-keep)
    .map((a) => ({
      from: clientIds.has(String(a.createdBy?.id)) ? "customer" : "team",
      at: a.createdDate ?? null,
      text: a.description ?? "",
    }));
}

/**
 * Add one action to a ticket. PATCH is partial: only the fields sent change.
 * An action without an id is inserted ("quando o Id não for informado ... as
 * ações ... serão inseridas"). `clients` is never sent, because clients left
 * out of a PATCH body are removed from the ticket.
 */
async function addAction(ticketId, type, html) {
  await mdApi("PATCH", "/tickets", {
    query: { id: ticketId },
    body: { actions: [{ type, description: html, createdBy: { id: agentId() } }] },
  });
}

module.exports = {
  HAY_TICKET_TAG,
  UNVERIFIED_TAG,
  TICKET_PUBLIC,
  ACTION_INTERNAL,
  ACTION_PUBLIC,
  agentId,
  cleanEmail,
  statusName,
  findPeopleByEmail,
  findOrCreateClient,
  shapePerson,
  idFrom,
  isClient,
  recentTickets,
  loadOwnTicket,
  latestPublicActions,
  addAction,
};
