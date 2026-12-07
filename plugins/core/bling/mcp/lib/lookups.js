/**
 * Bling lookups shared by the tools: resolving what a customer says (an order
 * number, a marketplace order number, an email, a phone, a CPF/CNPJ) to Bling
 * records, and the names behind the ids Bling returns.
 *
 * Endpoints (https://developer.bling.com.br/referencia, OpenAPI "Bling API v3"):
 *   GET /pedidos/vendas                 ?numero= | ?numerosLojas[]= | ?idContato=
 *   GET /pedidos/vendas/{id}            the order with items, installments, transport, invoice id
 *   GET /contatos                       ?pesquisa= (name, CPF/CNPJ, fantasia, email or code)
 *                                       ?numeroDocumento= (digits) | ?telefone=
 *   GET /contatos/{id}                  email, emailNotaFiscal, telefone, celular, address
 *   GET /situacoes/{id}                 a status name (order situations are configurable)
 *   GET /canais-venda/{id}              the store / marketplace an order came from
 *
 * An order lists its contact with id, name and document only, so checking that an
 * order belongs to the customer asking needs the contact record.
 */

const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { digits, sameEmail, samePhone, assertRecordAccess } = require("@hay/plugin-sdk/identity");
const { orderNotFoundError } = require("@hay/plugin-sdk/marketplace-orders");
const { blingApi, blingGetOrNull } = require("./client");
const { str, blingDate } = require("./format");

const MAX_CONTACT_CANDIDATES = 5;
const MAX_CONTACTS = 3;

/** The record's `data` (Bling wraps every answer in `{ data }`). */
const data = (body) => (body && typeof body === "object" ? body.data : undefined);

// --- Names behind ids (cached for the life of the server: they rarely change) ---

const statusNames = new Map();
const channelCache = new Map();

/** The name of an order status (situação), or "status <id>" when Bling cannot say. */
async function statusName(id) {
  if (!id) return null;
  if (statusNames.has(id)) return statusNames.get(id);
  const name = str(data(await blingGetOrNull(`/situacoes/${id}`))?.nome) || `status ${id}`;
  statusNames.set(id, name);
  return name;
}

/**
 * The sales channel (loja virtual, marketplace, hub or API) an order came from.
 * `loja.id` 0 means the order was typed into Bling by hand.
 * TODO(verify): the docs do not say outright that an order's `loja.id` is a
 * canal de venda id; both use the same "loja"/"canal" ids in Bling's filters.
 */
async function salesChannel(id) {
  if (!id) return { name: "Bling (manual order, no store)" };
  if (channelCache.has(id)) return channelCache.get(id);
  const channel = data(await blingGetOrNull(`/canais-venda/${id}`));
  const value = channel
    ? { id, name: str(channel.descricao) || `channel ${id}`, type: str(channel.tipo) }
    : { id, name: `store ${id}` };
  channelCache.set(id, value);
  return value;
}

/** Reset the name caches (tests). */
function clearCaches() {
  statusNames.clear();
  channelCache.clear();
}

// --- Contacts ---

async function getContact(id) {
  if (!id) return null;
  return data(await blingGetOrNull(`/contatos/${id}`)) || null;
}

/** Emails and phones on a contact, for identity checks. */
function contactIdentity(contact) {
  if (!contact) return { emails: [], phones: [] };
  return {
    emails: [contact.email, contact.emailNotaFiscal].filter(Boolean),
    phones: [contact.telefone, contact.celular].filter(Boolean),
  };
}

/** True when a CPF/CNPJ the customer typed is the one on the contact. */
function sameDocument(given, onRecord) {
  const a = digits(given);
  return a.length >= 11 && a === digits(onRecord);
}

/** Phone digits without Brazil's +55, as numbers are stored in Bling: "11987654321". */
function nationalPhone(phone) {
  const d = digits(phone);
  return d.length >= 12 && d.startsWith("55") ? d.slice(2) : d;
}

/**
 * Contacts matching an email, phone or CPF/CNPJ, read in full. Bling's free-text
 * `pesquisa` also matches names and codes, so every candidate is checked against
 * what was asked before it counts.
 *
 * @param {{ email?: string|null, phone?: string|null, document?: string|null }} by
 */
async function findContacts({ email, phone, document }) {
  let query;
  let matches;
  if (document) {
    query = { numeroDocumento: digits(document) };
    matches = (c) => sameDocument(document, c.numeroDocumento);
  } else if (email) {
    query = { pesquisa: email.trim() };
    matches = (c) => sameEmail(c.email, email) || sameEmail(c.emailNotaFiscal, email);
  } else if (phone) {
    // TODO(verify): the format Bling's `telefone` filter expects (national digits are sent).
    query = { telefone: nationalPhone(phone) };
    matches = (c) => samePhone(c.telefone, phone) || samePhone(c.celular, phone);
  } else {
    throw toolError("BAD_INPUT", "Give the customer's email, phone or CPF/CNPJ to look them up.");
  }

  const list = data(await blingApi("GET", "/contatos", { query: { ...query, limite: 20 } })) || [];
  const candidates = list.slice(0, MAX_CONTACT_CANDIDATES);
  const contacts = [];
  for (const candidate of candidates) {
    const contact = await getContact(candidate.id);
    if (contact && matches(contact)) contacts.push(contact);
  }
  return contacts;
}

// --- Orders ---

/** Most recent first (by order date, then id). */
function byNewest(a, b) {
  const da = blingDate(a.data) || "";
  const db = blingDate(b.data) || "";
  if (da !== db) return da < db ? 1 : -1;
  return (b.id || 0) - (a.id || 0);
}

/** A customer's orders across their contacts, most recent first. */
async function ordersForContacts(contacts) {
  const seen = new Set();
  const orders = [];
  for (const contact of contacts.slice(0, MAX_CONTACTS)) {
    const list =
      data(
        await blingApi("GET", "/pedidos/vendas", {
          query: { idContato: contact.id, limite: 100 },
        }),
      ) || [];
    for (const order of list) {
      if (seen.has(order.id)) continue;
      seen.add(order.id);
      orders.push(order);
    }
  }
  return orders.sort(byNewest);
}

async function getOrder(id) {
  return data(await blingGetOrNull(`/pedidos/vendas/${id}`)) || null;
}

/**
 * Order references as customers type them: "#1042", "1042", "Pedido 1042",
 * or a store / marketplace order number ("2000012345678901", "240101ABCD1234").
 */
function cleanReference(ref) {
  return String(ref ?? "")
    .trim()
    .replace(/^(?:(?:pedido|order|n[ºo°.]+)\s*)+/i, "")
    .replace(/^#/, "")
    .trim();
}

/**
 * Resolve an order reference. Tries the Bling order number, then the store /
 * marketplace order number (numeroLoja). Returns `{ order }`, or
 * `{ candidates }` (list rows) when several orders share the number (two
 * business units can reuse one): resolveOrderFor decides what the caller may
 * learn about them.
 *
 * @param {{ order_id?: string|number, order?: string }} args
 */
async function resolveOrder({ order_id, order }) {
  if (order_id !== undefined && order_id !== null && String(order_id).trim()) {
    const id = digits(order_id);
    const found = id ? await getOrder(id) : null;
    if (!found) {
      throw toolError(
        "NOT_FOUND",
        `No Bling order has id ${order_id}. Ask the customer for the order number instead.`,
      );
    }
    return { order: found };
  }

  const ref = cleanReference(order);
  if (!ref) {
    throw toolError(
      "BAD_INPUT",
      "Give the order number the customer has (the store's order number or the Bling number).",
    );
  }

  let matches = [];
  if (/^\d{1,9}$/.test(ref)) {
    matches = data(await blingApi("GET", "/pedidos/vendas", { query: { numero: ref } })) || [];
  }
  if (!matches.length) {
    matches =
      data(await blingApi("GET", "/pedidos/vendas", { query: { "numerosLojas[]": [ref] } })) || [];
  }

  if (!matches.length) {
    throw orderNotFoundError(
      ref,
      `No order ${ref} was found in Bling, neither as a Bling order number nor as a store or ` +
        "marketplace order number. Ask the customer to check the number in their order email, " +
        "or look their orders up by email, phone or CPF/CNPJ with bling_find_customer_orders.",
    );
  }
  if (matches.length > 1) return { candidates: matches };

  const full = await getOrder(matches[0].id);
  if (!full) {
    throw toolError("NOT_FOUND", `Order ${ref} could not be opened in Bling. Try again shortly.`);
  }
  return { order: full };
}

const DOCUMENT_MISMATCH =
  "The CPF/CNPJ given does not match this order. Nothing about the order can be shared or " +
  "changed; do not reveal or hint at any detail on it. Ask the customer to confirm the CPF used " +
  "at checkout, or hand off to the team.";

/**
 * Throw unless the caller may see this order (or invoice): staff, the verified
 * customer whose email/phone is on the contact, or a shopper who typed the
 * email or phone on it. A CPF/CNPJ is printed on invoices and boletos, so it
 * never opens an order on its own: when given it must also match, after the
 * email/phone did. The error never reveals the contact's data.
 */
function assertOrderAccess(identity, contact, args) {
  assertRecordAccess(identity, contactIdentity(contact), { email: args.email, phone: args.phone });
  if (identity.trust === "staff" || !args.document) return;
  if (!contact || !sameDocument(args.document, contact.numeroDocumento)) {
    throw toolError("PRECONDITION", DOCUMENT_MISMATCH, {
      details: { reason: "IDENTITY_MISMATCH" },
    });
  }
}

/** True when assertOrderAccess lets this caller see the order. */
function mayAccess(identity, contact, args) {
  try {
    assertOrderAccess(identity, contact, args);
    return true;
  } catch {
    return false;
  }
}

const candidateRow = (o) => ({
  order_id: o.id,
  number: o.numero,
  storeOrderNumber: str(o.numeroLoja),
  date: blingDate(o.data),
  total: o.total,
});

/**
 * Several orders share the number. Staff get the candidates to pick from.
 * Anyone else learns nothing about orders that are not theirs: the candidates
 * whose contact matches the caller are kept; one left is the order, several
 * are listed, none gives only the count.
 */
async function pickCandidate(candidates, args, identity) {
  const ref = cleanReference(args.order);
  const ask =
    "Ask the customer for the order date or the total to tell them apart, then call again " +
    "with order_id.";
  if (identity.trust === "staff") {
    throw toolError("PRECONDITION", `${candidates.length} Bling orders match ${ref}. ${ask}`, {
      details: { matches: candidates.slice(0, 5).map(candidateRow) },
    });
  }
  const theirs = [];
  for (const row of candidates.slice(0, 5)) {
    const order = await getOrder(row.id);
    if (!order) continue;
    const contact = await getContact(order.contato?.id);
    if (mayAccess(identity, contact, args)) theirs.push({ row, order, contact });
  }
  if (theirs.length === 1) return theirs[0];
  if (theirs.length > 1) {
    throw toolError("PRECONDITION", `${theirs.length} of this customer's orders match ${ref}. ${ask}`, {
      details: { matches: theirs.map((t) => candidateRow(t.row)) },
    });
  }
  // Same answers as for a single order, so the count is all that is revealed.
  const given = args.email || args.phone;
  throw toolError(
    "PRECONDITION",
    `${candidates.length} Bling orders match ${ref}. ` +
      (given
        ? "None of them matches the email/phone given. Do not reveal or hint at anything about " +
          "them; ask the customer to confirm the email used at checkout, or hand off to the team."
        : "Ask the customer for the email or phone used on the order first."),
    { details: { reason: given ? "IDENTITY_MISMATCH" : "IDENTITY_REQUIRED", count: candidates.length } },
  );
}

/** Resolve the order and its contact, then check the caller may see it. */
async function resolveOrderFor(args, identity) {
  const resolved = await resolveOrder(args);
  if (resolved.candidates) {
    const { order, contact } = await pickCandidate(resolved.candidates, args, identity);
    return { order, contact };
  }
  const contact = await getContact(resolved.order.contato?.id);
  assertOrderAccess(identity, contact, args);
  return { order: resolved.order, contact };
}

module.exports = {
  statusName,
  salesChannel,
  clearCaches,
  getContact,
  contactIdentity,
  sameDocument,
  findContacts,
  ordersForContacts,
  getOrder,
  resolveOrder,
  resolveOrderFor,
  assertOrderAccess,
  cleanReference,
  byNewest,
  data,
};
