/**
 * Zoho Desk domain helpers shared by the tools: status and priority words,
 * ticket and contact lookups, the access check, and the shapes the agent sees.
 *
 * System values (https://desk.zoho.com/DeskAPIDocument#Tickets):
 *   Status    Open, On Hold, Escalated, Closed (portals may add custom statuses)
 *   Priority  High, Medium, Low (portals may add custom priorities)
 *
 * Who may see or change a ticket: staff, or the customer Hay.chat core
 * verified for the conversation when their email or phone is on the ticket or
 * its contact (@hay/plugin-sdk/identity). An email typed in the chat is never
 * enough.
 */

const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { assertOwnsRecord, sameEmail, samePhone } = require("@hay/plugin-sdk/identity");
const { zdApi, dataOf } = require("./client");
const { norm } = require("./format");

/** Words people use for each status (English and Portuguese). First hit wins. */
const STATUS_WORDS = [
  ["Open", ["open", "opened", "reopen", "re open", "new", "aberto", "abrir", "reabrir", "novo"]],
  [
    "On Hold",
    ["on hold", "onhold", "hold", "pending", "waiting", "pendente", "aguardando", "em espera"],
  ],
  ["Escalated", ["escalated", "escalate", "escalado", "escalar"]],
  [
    "Closed",
    [
      "closed",
      "close",
      "resolved",
      "solved",
      "done",
      "fechado",
      "fechar",
      "resolvido",
      "encerrado",
      "encerrar",
    ],
  ],
];
const PRIORITY_WORDS = [
  ["High", ["high", "urgent", "critical", "alta", "alto", "urgente", "critico"]],
  ["Medium", ["medium", "normal", "media", "medio"]],
  ["Low", ["low", "baixa", "baixo"]],
];

function fromWords(table, value, label) {
  const raw = String(value ?? "").trim();
  const q = norm(raw);
  for (const [name, words] of table) {
    if (norm(name) === q || words.includes(q)) return name;
  }
  const allowed = table.map(([name]) => name);
  throw toolError("BAD_INPUT", `Unknown ${label} "${raw}". Use one of: ${allowed.join(", ")}.`);
}

const parseStatus = (value) => fromWords(STATUS_WORDS, value, "status");
const parsePriority = (value) => fromWords(PRIORITY_WORDS, value, "priority");

/** Zoho record ids are long numbers; ticket numbers (what customers see) are short. */
const ID_MIN_DIGITS = 13;

/** "#101", "ticket 101" or 101 → { number: "101" }; a record id → { id }. */
function parseTicketRef(value) {
  const match = String(value ?? "").match(/\d+/);
  if (!match) throw toolError("BAD_INPUT", "Give the ticket number, e.g. 101 or #101.");
  return match[0].length >= ID_MIN_DIGITS ? { id: match[0] } : { number: match[0] };
}

// ─────────────────────────────── contacts ───────────────────────────────

function shapeContact(contact) {
  const name =
    [contact.firstName, contact.lastName].filter(Boolean).join(" ") || contact.fullName || null;
  return {
    id: contact.id,
    name,
    email: contact.email ?? null,
    phone: contact.phone ?? null,
    mobile: contact.mobile ?? undefined,
    account: contact.account?.accountName ?? contact.account?.name ?? undefined,
  };
}

/**
 * Contacts with this email, or else this phone/mobile. Zoho Desk's search is a
 * wildcard search, so results are kept only when they really match.
 * Docs: https://desk.zoho.com/DeskAPIDocument#Search#Search_SearchContacts
 */
async function findContacts({ email, phone }) {
  if (email) {
    const res = await zdApi("GET", "/contacts/search", {
      query: { email: email.trim().toLowerCase(), limit: 10 },
    });
    const found = dataOf(res).filter((c) => sameEmail(c.email, email));
    if (found.length || !phone) return found;
  }
  if (!phone) return [];
  const [byPhone, byMobile] = await Promise.all([
    zdApi("GET", "/contacts/search", { query: { phone: phone.trim(), limit: 10 } }),
    zdApi("GET", "/contacts/search", { query: { mobile: phone.trim(), limit: 10 } }),
  ]);
  const byId = new Map();
  for (const contact of [...dataOf(byPhone), ...dataOf(byMobile)]) {
    if (samePhone(contact.phone, phone) || samePhone(contact.mobile, phone)) {
      byId.set(contact.id, contact);
    }
  }
  return [...byId.values()];
}

// ─────────────────────────────── tickets ───────────────────────────────

function summarizeTicket(ticket) {
  return {
    id: ticket.id,
    number: ticket.ticketNumber ?? null,
    subject: ticket.subject ?? null,
    status: ticket.status ?? null,
    priority: ticket.priority ?? null,
    createdAt: ticket.createdTime ?? null,
    updatedAt: ticket.modifiedTime ?? null,
  };
}

/**
 * A contact's most recently changed tickets.
 * Docs: https://desk.zoho.com/DeskAPIDocument#Search#Search_SearchTickets
 */
async function ticketsOf(contactId, limit = 10) {
  const res = await zdApi("GET", "/tickets/search", {
    query: { contactId, sortBy: "-modifiedTime", limit },
  });
  return { tickets: dataOf(res).map(summarizeTicket), total: res?.count ?? undefined };
}

/** The emails and phones on a ticket and its contact. */
function ownersOf(ticket) {
  const contact = ticket.contact || {};
  return {
    emails: [ticket.email, contact.email].filter(Boolean),
    phones: [ticket.phone, contact.phone, contact.mobile].filter(Boolean),
  };
}

/**
 * Load a ticket (by number or id) with its contact, department and assignee,
 * and check the caller may see or change it before anything is returned or
 * written.
 * Docs: https://desk.zoho.com/DeskAPIDocument#Tickets#Tickets_Getaticket
 */
async function loadTicket(ticketRef, identity) {
  if (identity.trust === "none") {
    // Same check as below, before spending any request.
    assertOwnsRecord(identity, { emails: [], phones: [] });
  }
  const ref = parseTicketRef(ticketRef);
  const notFound = () =>
    toolError(
      "NOT_FOUND",
      `There is no ticket #${ref.number ?? ref.id} in Zoho Desk. Ask the customer to check the ` +
        "number, or list their tickets with zoho_desk_find_tickets.",
    );
  let id = ref.id;
  if (!id) {
    const found = dataOf(
      await zdApi("GET", "/tickets/search", { query: { ticketNumber: ref.number, limit: 1 } }),
    );
    if (!found.length) throw notFound();
    id = found[0].id;
  }
  let ticket;
  try {
    ticket = await zdApi("GET", `/tickets/${id}`, {
      query: { include: "contacts,departments,assignee" },
    });
  } catch (err) {
    if (err?.code === "NOT_FOUND") throw notFound();
    throw err;
  }
  assertOwnsRecord(identity, ownersOf(ticket));
  return ticket;
}

module.exports = {
  parseStatus,
  parsePriority,
  parseTicketRef,
  shapeContact,
  findContacts,
  summarizeTicket,
  ticketsOf,
  ownersOf,
  loadTicket,
};
