/**
 * Order tools — "where is my order?", "what did I buy?".
 *
 *   omie_list_customer_orders  (customer lookup) → ListarPedidos (filtrar_por_cliente),
 *                              last page first: Omie lists oldest first
 *   omie_get_order             ListarPedidos (numero_pedido_de/ate) | ConsultarPedido
 *                              → ConsultarCliente (ownership) → ListarEtapasFaturamento
 *
 * Read only. Changing, cancelling or invoicing an order stays with the
 * merchant's team: those move stock, accounts and tax records in Omie.
 */

const { z } = require("zod");
const {
  callerIdentity,
  assertRecordAccess,
  SHOPPER_EMAIL_HINT,
  SHOPPER_PHONE_HINT,
} = require("@hay/plugin-sdk/identity");
const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { handle } = require("../lib/format");
const {
  MAX_ORDERS,
  contactsOf,
  getClient,
  resolveCustomers,
  singleClient,
  stageNames,
  ordersOfClient,
  findOrder,
  shapeOrderRow,
  shapeOrder,
} = require("../lib/omie");
const { CUSTOMER_SHAPE } = require("./customers");

const ORDER_REF = {
  reference: z
    .string()
    .optional()
    .describe("The order number shown in Omie, e.g. 1042 or #1042."),
  order_id: z
    .string()
    .optional()
    .describe("Internal Omie order id (codigo_pedido), from omie_list_customer_orders."),
  email: z.string().optional().describe(SHOPPER_EMAIL_HINT),
  phone: z.string().optional().describe(SHOPPER_PHONE_HINT),
};

/** The order, once the caller has shown it is theirs (or is staff). */
async function resolveOrderFor(args, extra) {
  const order = await findOrder(args);
  const clientId = order.cabecalho?.codigo_cliente;
  const client = clientId ? await getClient(clientId) : null;
  assertRecordAccess(callerIdentity(extra), contactsOf(client), args);
  return order;
}

function registerOrderTools(server) {
  server.tool(
    "omie_list_customer_orders",
    "List a customer's sales orders in Omie, newest first, when they have no order number. " +
      "Finds the customer by CPF/CNPJ (most reliable), email or phone. Works only for the " +
      "verified customer and returns only their orders: number, status (open, invoiced, " +
      "cancelled, returned...), billing step, dates, total and tracking code. Call " +
      "omie_get_order for items and installments, omie_get_invoice for the nota fiscal.",
    {
      ...CUSTOMER_SHAPE,
      customer_id: z
        .string()
        .optional()
        .describe("Omie customer_id from omie_find_customer, when the customer has several."),
    },
    handle(async (args, extra) => {
      const { clients } = await resolveCustomers(args, extra);
      const client = singleClient(clients, args.customer_id);
      const [orders, names] = await Promise.all([
        ordersOfClient(client.codigo_cliente_omie),
        stageNames(),
      ]);
      if (!orders.length) {
        throw toolError(
          "NOT_FOUND",
          `${client.razao_social || "This customer"} has no sales orders in Omie. If they bought ` +
            "recently, the order may not be in the ERP yet; otherwise hand off to the team.",
        );
      }
      const rows = orders.slice(0, MAX_ORDERS).map((o) => shapeOrderRow(o, names));
      const latest = rows[0];
      return {
        customer_id: client.codigo_cliente_omie,
        orders: rows,
        summary:
          `Found ${orders.length} order${orders.length === 1 ? "" : "s"}` +
          (orders.length > rows.length ? ` (showing the ${rows.length} most recent)` : "") +
          `. Most recent: order ${latest.number ?? latest.order_id}, ${latest.statusLabel}` +
          (latest.createdAt ? `, placed ${latest.createdAt}` : "") +
          ".",
      };
    }),
  );

  server.tool(
    "omie_get_order",
    "Get one sales order from Omie by its number or order_id: status (open, invoiced, " +
      "cancelled, returned, closed) and the company's billing step, dates (placed, expected " +
      "billing, invoiced), items, totals in BRL, installments and payment method, carrier " +
      "tracking code and link. Unless the customer is verified, pass the email or phone they " +
      "gave: it must match the customer on the order. For the nota fiscal and DANFE use " +
      "omie_get_invoice.",
    ORDER_REF,
    handle(async (args, extra) => {
      const order = await resolveOrderFor(args, extra);
      const shaped = shapeOrder(order, await stageNames());
      const tracking = shaped.shipping?.trackingCode;
      shaped.summary =
        `Order ${shaped.number ?? shaped.order_id}: ${shaped.statusLabel}` +
        (shaped.step && shaped.step !== shaped.statusLabel ? ` (${shaped.step})` : "") +
        (shaped.dates?.createdAt ? `, placed ${shaped.dates.createdAt}` : "") +
        (shaped.totals?.total !== undefined ? `, total R$ ${shaped.totals.total.toFixed(2)}` : "") +
        (tracking ? `, tracking code ${tracking}` : "") +
        ".";
      if (shaped.status === "invoiced") {
        shaped.next = "The order is invoiced: omie_get_invoice gives the NF-e and the DANFE link.";
      }
      return shaped;
    }),
  );
}

module.exports = { registerOrderTools, resolveOrderFor };
