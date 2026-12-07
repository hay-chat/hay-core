/**
 * Customer tools (personal data: toolRisk `customerData`, so core runs them
 * only for a verified customer and they search by that customer's own email).
 *
 *   loja_integrada_find_customer         GET /v1/cliente/search?cliente_email= → GET /v1/cliente/{id}
 *   loja_integrada_list_customer_orders  cliente/search → GET /v1/pedido/search?cliente_id=
 *
 * The API searches customers by email only (no CPF or phone filter is
 * documented), so a CPF identifies an order (see loja_integrada_get_order),
 * not a customer.
 */

const { z } = require("zod");
const { callerIdentity, verifiedEmail } = require("@hay/plugin-sdk/identity");
const { liApi, liList } = require("../lib/client");
const { ok, fail, toolError, READ } = require("../lib/format");
const { listOrdersForCustomer, summarizeOrder } = require("../lib/orders");

const EMAIL = z
  .string()
  .optional()
  .describe("Customer email, e.g. ana@example.com. Defaults to the verified customer's email.");

/** Customers registered with this email (exact match, case-insensitive). */
async function customersByEmail(email) {
  const wanted = String(email || "").trim().toLowerCase();
  if (!wanted || !wanted.includes("@")) {
    throw toolError("BAD_INPUT", "Pass the customer's email address, e.g. ana@example.com.");
  }
  const { items } = await liList("/v1/cliente/search", { cliente_email: wanted });
  return items.filter((c) => String(c.email || "").trim().toLowerCase() === wanted);
}

function noCustomer(email) {
  return toolError(
    "NOT_FOUND",
    `No customer account with the email ${email}. Ask whether they used another email at ` +
      "checkout, or ask for the order number and look it up with loja_integrada_get_order.",
  );
}

/** "12345678909" → "***.***.*89-09"; CNPJ keeps its branch and check digits. */
function maskDocument(value) {
  const d = String(value || "").replace(/\D/g, "");
  if (d.length === 11) return `***.***.*${d.slice(7, 9)}-${d.slice(9)}`;
  if (d.length === 14) return `**.***.***/${d.slice(8, 12)}-${d.slice(12)}`;
  return null;
}

function registerCustomerTools(server) {
  server.registerTool(
    "loja_integrada_find_customer",
    {
      description:
        "Find the customer's account by email: name, phones, masked CPF/CNPJ, saved addresses, " +
        "customer group, and their 5 most recent orders.",
      inputSchema: { email: EMAIL },
      annotations: READ,
    },
    async (args, extra) => {
      try {
        const email = verifiedEmail(callerIdentity(extra), args.email);
        const matches = await customersByEmail(email);
        if (!matches.length) throw noCustomer(email);
        const customer = await liApi("GET", `/v1/cliente/${matches[0].id}`);
        const { orders, total } = await listOrdersForCustomer(customer.id, 5);
        return ok({
          id: customer.id,
          name: customer.nome ?? null,
          email: customer.email ?? null,
          type: customer.tipo ?? null,
          document: maskDocument(customer.cpf || customer.cnpj),
          companyName: customer.razao_social ?? null,
          phones: [customer.telefone_celular, customer.telefone_principal, customer.telefone_comercial].filter(Boolean),
          group: customer.grupo?.nome ?? null,
          acceptsNewsletter: customer.aceita_newsletter ?? null,
          createdAt: customer.data_criacao ?? null,
          addresses: (customer.enderecos || []).map((a) => ({
            street: a.endereco ?? null,
            number: a.numero ?? null,
            complement: a.complemento ?? null,
            district: a.bairro ?? null,
            city: a.cidade ?? null,
            state: a.estado ?? null,
            zipcode: a.cep ?? null,
            main: Boolean(a.principal),
          })),
          orderCount: total,
          recentOrders: orders.map(summarizeOrder),
          otherAccountsWithThisEmail: matches.length - 1,
        });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "loja_integrada_list_customer_orders",
    {
      description:
        "List the customer's orders by email, newest first: number, status, date and total. " +
        "Open one with loja_integrada_get_order for details and tracking.",
      inputSchema: {
        email: EMAIL,
        limit: z.number().int().min(1).max(20).optional().describe("How many orders (default 10, max 20)."),
      },
      annotations: READ,
    },
    async (args, extra) => {
      try {
        const email = verifiedEmail(callerIdentity(extra), args.email);
        const matches = await customersByEmail(email);
        if (!matches.length) throw noCustomer(email);
        const limit = args.limit ?? 10;
        const lists = await Promise.all(matches.slice(0, 3).map((c) => listOrdersForCustomer(c.id, limit)));
        const orders = lists
          .flatMap((l) => l.orders)
          .sort((a, b) => Number(b.numero) - Number(a.numero))
          .slice(0, limit);
        const total = lists.every((l) => l.total !== null)
          ? lists.reduce((s, l) => s + l.total, 0)
          : null;
        return ok({
          email,
          total,
          orders: orders.map(summarizeOrder),
          more:
            total !== null && total > orders.length
              ? `${total - orders.length} older orders not shown.`
              : null,
        });
      } catch (err) {
        return fail(err);
      }
    },
  );
}

module.exports = { registerCustomerTools, maskDocument };
