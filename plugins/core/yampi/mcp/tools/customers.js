/**
 * Customer tools.
 *
 *   yampi_find_customer          GET /search/customers?q=<email|CPF/CNPJ>, verified exactly
 *   yampi_list_customer_orders   GET /orders?customer_document= | /search/orders?q=<email>
 *
 * Docs: https://docs.yampi.com.br/api-reference/busca/clientes/listar-clientes-retornados-pela-busca
 *       https://docs.yampi.com.br/api-reference/busca/pedidos/listar-pedidos-retornados-pela-busca
 *       https://docs.yampi.com.br/api-reference/pedidos/pedido/listar-pedidos (customer_document)
 *
 * `/customers` has no email or document filter, so lookups go through the
 * search endpoints and every hit is checked for an exact email / CPF / CNPJ
 * match before anything is returned. Orders by CPF/CNPJ use the documented
 * `customer_document` filter; without a document the order search by email is
 * filtered to orders whose customer email matches exactly.
 *
 * Customer data: only the verified customer's own (see @hay/plugin-sdk/identity).
 * A CPF is not part of a verified identity, so a CPF lookup by a verified
 * customer is checked against their email/phone before anything is returned.
 */

const { z } = require("zod");
const { yampiList, rel } = require("../lib/client");
const { callerIdentity, lookupFor, assertOwnsRecord } = require("@hay/plugin-sdk/identity");
const {
  ok,
  fail,
  toolError,
  when,
  sortKey,
  phoneOf,
  phoneVariants,
  documentDigits,
  sameEmail,
  digits,
  READ,
} = require("../lib/format");
const { summarizeOrder } = require("../lib/orders");

const LIST_INCLUDES = ["status", "transactions", "customer"];

const LOOKUP_INPUT = {
  email: z.string().optional().describe("Email address used at checkout."),
  document: z
    .string()
    .optional()
    .describe("The customer's CPF or CNPJ, with or without punctuation (e.g. 123.456.789-09)."),
};

/** Mask a CPF/CNPJ to its type and last two digits; the agent never needs the whole number. */
function maskedDocument(customer) {
  const cpf = digits(customer.cpf);
  const cnpj = digits(customer.cnpj);
  if (cpf) return `CPF ending ${cpf.slice(-2)}`;
  if (cnpj) return `CNPJ ending ${cnpj.slice(-2)}`;
  return null;
}

function summarizeCustomer(c) {
  return {
    id: c.id,
    name: c.generic_name || c.name || null,
    email: c.email || null,
    phone: phoneOf(c.phone),
    type: c.type === "j" ? "company" : "person",
    document: maskedDocument(c),
    createdAt: when(c.created_at),
  };
}

async function findCustomerByEmail(email) {
  const { items } = await yampiList("/search/customers", { q: email, limit: 20 });
  return items.find((c) => sameEmail(c.email, email)) || null;
}

async function findCustomerByDocument(doc) {
  const { items } = await yampiList("/search/customers", { q: doc, limit: 20 });
  return items.find((c) => digits(c.cpf) === doc || digits(c.cnpj) === doc) || null;
}

/**
 * Who to look up, for this caller. Staff get what they asked; a verified
 * customer gets their own records (a document lookup must land on a record
 * that matches their email/phone); anyone else is refused.
 */
async function resolveSubject(identity, { email, document }) {
  const askedEmail = email?.trim() || undefined;
  const doc = document ? documentDigits(document) : null;
  if (document && !doc) {
    throw toolError("BAD_INPUT", `"${document}" is not a CPF (11 digits) or CNPJ (14 digits).`);
  }
  const { email: lookupEmail } = lookupFor(identity, { email: askedEmail });
  if (identity.trust === "staff" && !lookupEmail && !doc) {
    throw toolError("BAD_INPUT", "Provide the customer's email or CPF/CNPJ.");
  }

  let account = null;
  if (doc && (identity.trust === "staff" || !askedEmail)) {
    account = await findCustomerByDocument(doc);
  } else if (lookupEmail) {
    account = await findCustomerByEmail(lookupEmail);
  }
  if (identity.trust === "staff") {
    return { account, email: account?.email || lookupEmail || null, doc };
  }
  // Not staff: orders are only ever listed by the matched account's own
  // document/email, never by a document the caller typed.
  if (!account) return { account: null, email: lookupEmail, doc: null };
  assertOwnsRecord(identity, { emails: [account.email], phones: phoneVariants(account.phone) });
  if (doc && doc !== documentDigits(account.cpf || account.cnpj)) {
    throw toolError(
      "PRECONDITION",
      "That CPF/CNPJ is not the one on this customer's account. Only their own records can be " +
        "looked up; do not reveal or hint at anything about other customers.",
    );
  }
  return { account, email: account.email || lookupEmail || null, doc: null };
}

/** A customer's orders, newest first: by CPF/CNPJ when known, else by exact email. */
async function ordersFor({ account, email, doc }, { limit, page }) {
  const document = doc || documentDigits(account?.cpf || account?.cnpj);
  if (document) {
    const { items, total } = await yampiList(
      "/orders",
      { customer_document: document, include: LIST_INCLUDES, limit, page },
      { fresh: true },
    );
    return { items: sortNewest(items), total };
  }
  if (!email) return { items: [], total: 0 };
  const { items } = await yampiList(
    "/search/orders",
    { q: email, include: LIST_INCLUDES, limit: 50, page },
    { fresh: true },
  );
  const mine = items.filter(
    (o) =>
      sameEmail(rel(o.customer)?.email, email) ||
      (account && String(o.customer_id) === String(account.id)),
  );
  return { items: sortNewest(mine).slice(0, limit), total: null };
}

function sortNewest(orders) {
  return orders.slice().sort((a, b) => sortKey(b.created_at).localeCompare(sortKey(a.created_at)));
}

function registerCustomerTools(server) {
  server.registerTool(
    "yampi_find_customer",
    {
      description:
        "Find a customer by email (exact) or CPF/CNPJ, with their 5 most recent orders " +
        "(ids, numbers, status, payment method) so the next step needs no extra lookup. " +
        "found=false when nothing matches. Phone search is not supported: ask for the email, " +
        "the CPF or the order number.",
      inputSchema: LOOKUP_INPUT,
      annotations: READ,
    },
    async (args, extra) => {
      try {
        const subject = await resolveSubject(callerIdentity(extra), args);
        if (!subject.account) {
          return ok({
            found: false,
            message:
              `No customer found for ${args.email || "that document"}. Ask for the email used ` +
              "at checkout, or the order number.",
          });
        }
        const { items } = await ordersFor(subject, { limit: 5, page: 1 });
        return ok({
          found: true,
          customer: summarizeCustomer(subject.account),
          recentOrders: items.slice(0, 5).map(summarizeOrder),
        });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "yampi_list_customer_orders",
    {
      description:
        "List a customer's orders by email or CPF/CNPJ, newest first, one page at a time. " +
        "Includes cancelled orders. Use the order number from here with yampi_get_order.",
      inputSchema: {
        ...LOOKUP_INPUT,
        limit: z.number().int().min(1).optional().describe("Orders per page (default 10, max 50)."),
        page: z.number().int().min(1).optional().describe("Page number (default 1)."),
      },
      annotations: READ,
    },
    async ({ email, document, limit, page }, extra) => {
      try {
        const subject = await resolveSubject(callerIdentity(extra), { email, document });
        const perPage = Math.min(limit ?? 10, 50);
        const { items, total } = await ordersFor(subject, { limit: perPage, page: page ?? 1 });
        return ok({
          customerId: subject.account?.id ?? null,
          items: items.map(summarizeOrder),
          page: page ?? 1,
          total,
          ...(items.length ? {} : { message: "No orders found. Ask for the order number." }),
        });
      } catch (err) {
        return fail(err);
      }
    },
  );
}

module.exports = { registerCustomerTools, summarizeCustomer, resolveSubject };
