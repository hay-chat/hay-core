/**
 * Customer tools (personal data: toolRisk `customerData`, so core runs them
 * only for a verified customer and they search by that customer's own email).
 *
 *   wake_find_customer          GET /usuarios/email/{email} (+ recent orders)
 *   wake_list_customer_orders   GET /usuarios/{email}/pedidos → GET /pedidos?listaPedidosIds=
 *
 * Wake can also find a customer by CPF/CNPJ (/usuarios/cpf/{cpf}), but a CPF is
 * not proof of identity, so the tools only look up the verified customer's email.
 */

const { z } = require("zod");
const { callerIdentity, verifiedEmail, sameEmail } = require("@hay/plugin-sdk/identity");
const { wakeGet, pathSegment, WakeApiError } = require("../lib/client");
const { ok, fail, text, toolError, READ } = require("../lib/format");
const { statusNames, summarizeOrder, validDate } = require("../lib/orders");

/** Most orders one listaPedidosIds call returns. */
const MAX_IDS = 50;

const EMAIL = z
  .string()
  .optional()
  .describe("Customer email, e.g. ana@example.com. Defaults to the verified customer's email.");

function normalizeEmail(email) {
  const wanted = String(email || "").trim().toLowerCase();
  if (!wanted || !wanted.includes("@")) {
    throw toolError("BAD_INPUT", "Pass the customer's email address, e.g. ana@example.com.");
  }
  return wanted;
}

function noCustomer(email) {
  return toolError(
    "NOT_FOUND",
    `No customer account with the email ${email}. Ask whether they used another email at ` +
      "checkout, or ask for the order number and look it up with wake_get_order.",
  );
}

/** GET /usuarios/email/{email}; null when there is no such customer. */
async function customerByEmail(email) {
  try {
    const user = await wakeGet(`/usuarios/email/${pathSegment(email)}`);
    return user && sameEmail(user.email, email) ? user : null;
  } catch (err) {
    if (err instanceof WakeApiError && err.notFound) return null;
    throw err;
  }
}

/**
 * The customer's most recent orders, newest first, and how many they have.
 * Order ids grow over time, so the highest ids are the newest. Rows that are
 * not this customer's (by email) are dropped.
 */
async function recentOrders(email, limit) {
  let refs;
  try {
    refs = await wakeGet(`/usuarios/${pathSegment(email)}/pedidos`);
  } catch (err) {
    if (err instanceof WakeApiError && err.notFound) return { orders: [], total: 0 };
    throw err;
  }
  const ids = (Array.isArray(refs) ? refs : [])
    .map((r) => Number(r.pedidoId))
    .filter((n) => Number.isInteger(n) && n > 0)
    .sort((a, b) => b - a);
  if (!ids.length) return { orders: [], total: 0 };
  const wanted = ids.slice(0, Math.min(limit, MAX_IDS));
  const [rows, names] = await Promise.all([
    wakeGet("/pedidos", { listaPedidosIds: wanted.join(","), quantidadeRegistros: wanted.length }),
    statusNames(),
  ]);
  const orders = (Array.isArray(rows) ? rows : [])
    .filter((o) => sameEmail(o.usuario?.email, email))
    .sort((a, b) => Number(b.pedidoId) - Number(a.pedidoId))
    .map((o) => summarizeOrder(o, names));
  return { orders, total: ids.length };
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
    "wake_find_customer",
    {
      description:
        "Find the customer's account by email: name, phones, masked CPF/CNPJ, person or " +
        "company, whether the account is blocked or awaiting approval, and their 5 most recent " +
        "orders.",
      inputSchema: { email: EMAIL },
      annotations: READ,
    },
    async (args, extra) => {
      try {
        const email = normalizeEmail(verifiedEmail(callerIdentity(extra), args.email));
        const user = await customerByEmail(email);
        if (!user) throw noCustomer(email);
        const { orders, total } = await recentOrders(email, 5);
        return ok({
          id: user.usuarioId ?? null,
          name: text(user.nome),
          email: text(user.email),
          type: text(user.tipoPessoa),
          document: maskDocument(user.cpf || user.cnpj),
          companyName: text(user.razaoSocial),
          phones: [user.telefoneCelular, user.telefoneResidencial, user.telefoneComercial]
            .map(text)
            .filter(Boolean),
          blocked: typeof user.bloqueado === "boolean" ? user.bloqueado : null,
          approved: typeof user.aprovado === "boolean" ? user.aprovado : null,
          createdAt: validDate(user.dataCriacao),
          orderCount: total,
          recentOrders: orders,
        });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "wake_list_customer_orders",
    {
      description:
        "List the customer's orders by email, newest first: number, status, date, total and " +
        "item count. Open one with wake_get_order for details, tracking and invoice.",
      inputSchema: {
        email: EMAIL,
        limit: z.number().int().min(1).max(20).optional().describe("How many orders (default 10, max 20)."),
      },
      annotations: READ,
    },
    async (args, extra) => {
      try {
        const email = normalizeEmail(verifiedEmail(callerIdentity(extra), args.email));
        const limit = args.limit ?? 10;
        const { orders, total } = await recentOrders(email, limit);
        if (!total) {
          const user = await customerByEmail(email);
          if (!user) throw noCustomer(email);
        }
        return ok({
          email,
          total,
          orders,
          more: total > limit ? `${total - limit} older orders not shown.` : null,
        });
      } catch (err) {
        return fail(err);
      }
    },
  );
}

module.exports = { registerCustomerTools, maskDocument };
