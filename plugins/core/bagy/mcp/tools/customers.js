/**
 * Customer tools.
 *
 *   bagy_find_customer          GET /customers?email= | ?cpf= | ?cnpj=, then /customers/{id}
 *                               and GET /orders?customer_id= (5 most recent)
 *   bagy_list_customer_orders   the same lookup, then a page of orders
 *
 * Docs: https://developers.bagy.com.br/#listagem-de-clientes-get (filters
 * email, cpf, cnpj), #consultar-dados-do-cliente-get, #listagem-de-pedidos-get
 * (filter customer_id, sort id_desc).
 *
 * Every hit is verified: the email or document must match exactly before a
 * customer or order is returned, and order rows of anyone else are dropped
 * even if the API ignored the customer filter. Bagy cannot search customers
 * by phone.
 * A verified customer may look up only themselves: by their own email, or by
 * a CPF/CNPJ whose account carries their email or phone.
 */

const { z } = require("zod");
const {
  callerIdentity,
  lookupFor,
  assertOwnsRecord,
  ownsRecord,
  sameEmail,
  digits,
} = require("@hay/plugin-sdk/identity");
const { bagyApi, bagyList, BagyApiError } = require("../lib/client");
const { ok, fail, toolError, text, date, READ } = require("../lib/format");
const { summarizeOrder } = require("../lib/orders");

const LOOKUP = {
  email: z.string().optional().describe("Email the customer used at checkout."),
  document: z
    .string()
    .optional()
    .describe("The customer's CPF (11 digits) or CNPJ (14 digits); punctuation is fine."),
};

function formatCnpj(d) {
  return `${d.slice(0, 2)}.${d.slice(2, 5)}.${d.slice(5, 8)}/${d.slice(8, 12)}-${d.slice(12)}`;
}

function formatCpf(d) {
  return `${d.slice(0, 3)}.${d.slice(3, 6)}.${d.slice(6, 9)}-${d.slice(9)}`;
}

async function findByEmail(email) {
  const { items } = await bagyList("/customers", "Customers", "Customer", { email, limit: 10 });
  return items.find((c) => sameEmail(c.email, email)) || null;
}

/** Stores keep documents with or without punctuation: try both, match on digits. */
async function findByDocument(raw) {
  const wanted = digits(raw);
  const field = wanted.length === 11 ? "cpf" : wanted.length === 14 ? "cnpj" : null;
  if (!field) {
    throw toolError("BAD_INPUT", `"${raw}" is not a CPF (11 digits) or CNPJ (14 digits).`);
  }
  const shapes = [wanted, field === "cpf" ? formatCpf(wanted) : formatCnpj(wanted)];
  for (const value of shapes) {
    const { items } = await bagyList("/customers", "Customers", "Customer", {
      [field]: value,
      limit: 10,
    });
    const hit = items.find((c) => digits(c[field]) === wanted);
    if (hit) return hit;
  }
  return null;
}

async function getCustomer(id) {
  try {
    const data = await bagyApi("GET", `/customers/${id}`);
    return data?.Customer || null;
  } catch (err) {
    if (err instanceof BagyApiError && err.status === 404) return null;
    throw err;
  }
}

/**
 * Resolve the customer the caller may see, or null when nothing matches.
 * Staff search by anything; a verified customer only for themselves.
 */
async function resolveCustomer({ email, document }, extra) {
  const identity = callerIdentity(extra);
  const askedEmail = email?.trim() || undefined;
  const askedDocument = document?.trim() || undefined;
  if (!askedEmail && !askedDocument && identity.trust === "staff") {
    throw toolError(
      "BAD_INPUT",
      "Pass the customer's email or CPF/CNPJ. Bagy cannot search customers by phone.",
    );
  }
  // A document is not part of a verified identity: look it up, then check the
  // account belongs to the verified customer before returning anything.
  const lookupEmail = askedDocument
    ? undefined
    : lookupFor(identity, { email: askedEmail }).email || undefined;
  if (!askedDocument && !lookupEmail) {
    throw toolError(
      "PRECONDITION",
      "The verified customer has no email on file. Ask for their CPF/CNPJ or the order number.",
    );
  }
  if (askedDocument && identity.trust === "none") {
    lookupFor(identity, {}); // throws the shared "not verified" refusal
  }

  const hit = lookupEmail ? await findByEmail(lookupEmail) : await findByDocument(askedDocument);
  if (!hit) return null;
  const customer = (await getCustomer(hit.id)) || hit;
  const contacts = { emails: [customer.email], phones: [customer.phone, customer.cellphone] };
  // Someone else's CPF/CNPJ reads as "no match", the same as one nobody has:
  // a different refusal would tell a customer the document belongs to a shopper here.
  if (askedDocument && identity.trust === "verified" && !ownsRecord(identity, contacts)) {
    return null;
  }
  assertOwnsRecord(identity, contacts);
  return customer;
}

/** "00474780040" → "***.***.*00-40"; a CNPJ keeps its branch and check digits. */
function maskDocument(value) {
  const d = digits(value);
  if (d.length === 11) return `***.***.*${d.slice(7, 9)}-${d.slice(9)}`;
  if (d.length === 14) return `**.***.***/${d.slice(8, 12)}-${d.slice(12)}`;
  return null;
}

function summarizeCustomer(c) {
  return {
    id: text(c.id),
    name: text(c.name),
    email: text(c.email),
    phone: text(c.cellphone) || text(c.phone),
    document: maskDocument(c.cpf) || maskDocument(c.cnpj),
    companyName: text(c.company_name),
    city: text(c.city),
    state: text(c.state),
    registeredOn: date(c.registration_date),
    lastPurchase: date(c.last_purchase),
  };
}

/**
 * A page of the customer's orders, newest first. Rows of any other customer
 * are dropped; `total` is then unknown (null) because the API's count can't
 * be trusted.
 */
async function ordersFor(customerId, { limit, page }) {
  const { items, total } = await bagyList("/orders", "Orders", "Order", {
    customer_id: customerId,
    sort: "id_desc",
    limit,
    page,
  });
  const own = items.filter((o) => text(o.customer_id) === text(customerId));
  return { items: own, total: own.length === items.length ? total : null };
}

const NOT_FOUND_MESSAGE =
  "No customer matches that email or document. Ask for the email used at checkout or the " +
  "order number (orders placed without an account can be opened with bagy_get_order).";

function registerCustomerTools(server) {
  server.registerTool(
    "bagy_find_customer",
    {
      description:
        "Find a customer by email (exact) or CPF/CNPJ, with their 5 most recent orders " +
        "(order numbers, status, total, tracking code) so the next step needs no extra lookup. " +
        "found=false when nothing matches. Bagy cannot search by phone: ask for the email, " +
        "CPF or the order number.",
      inputSchema: LOOKUP,
      annotations: READ,
    },
    async (args, extra) => {
      try {
        const customer = await resolveCustomer(args, extra);
        if (!customer) return ok({ found: false, message: NOT_FOUND_MESSAGE });
        const { items, total } = await ordersFor(customer.id, { limit: 5, page: 1 });
        return ok({
          found: true,
          customer: summarizeCustomer(customer),
          orderCount: total,
          recentOrders: items.map(summarizeOrder),
        });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "bagy_list_customer_orders",
    {
      description:
        "List a customer's orders, newest first, by their email or CPF/CNPJ (10 per page; " +
        "pass page for more). Each row has the order number, date, status, total and tracking " +
        "code; open one with bagy_get_order.",
      inputSchema: {
        ...LOOKUP,
        page: z.number().int().min(1).optional().describe("Page number, from 1 (default 1)."),
      },
      annotations: READ,
    },
    async (args, extra) => {
      try {
        const customer = await resolveCustomer(args, extra);
        if (!customer) return ok({ found: false, message: NOT_FOUND_MESSAGE });
        const page = args.page ?? 1;
        const { items, total } = await ordersFor(customer.id, { limit: 10, page });
        return ok({
          found: true,
          customerName: text(customer.name),
          page,
          total,
          hasMore: total === null ? null : page * 10 < total,
          orders: items.map(summarizeOrder),
        });
      } catch (err) {
        return fail(err);
      }
    },
  );
}

module.exports = { registerCustomerTools, maskDocument };
