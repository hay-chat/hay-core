/**
 * Order tools (read-only).
 *
 *   wake_get_order            GET /pedidos/{id} + historicoSituacao + rastreamento + status/payment names
 *   wake_get_order_tracking   GET /pedidos/{id} (ownership) + rastreamento: tracking code, carrier, nota fiscal
 *
 * No store-wide order browsing on purpose: a customer-facing agent only sees
 * orders whose owner it has matched (email or phone, or a verified customer; a
 * CPF/CNPJ is checked in addition, never instead).
 */

const { z } = require("zod");
const { SHOPPER_EMAIL_HINT, SHOPPER_PHONE_HINT } = require("@hay/plugin-sdk/identity");
const { ok, fail, READ } = require("../lib/format");
const {
  resolveOrderFor,
  statusNames,
  paymentMethodNames,
  getStatusHistory,
  getShipments,
  enrichOrder,
  validDate,
} = require("../lib/orders");

const ORDER_REF = {
  order_number: z
    .string()
    .min(1)
    .describe('The order number the customer sees, e.g. "2042" or "#2042".'),
  email: z.string().optional().describe(SHOPPER_EMAIL_HINT),
  phone: z.string().optional().describe(SHOPPER_PHONE_HINT),
  cpf: z
    .string()
    .optional()
    .describe(
      'Optional CPF or CNPJ the customer gave, with or without punctuation, e.g. "123.456.789-09". ' +
        "Checked in addition to the email or phone, never instead.",
    ),
};

const NO_TRACKING_ACCESS =
  "Tracking could not be read (the API token may lack access to tracking). Do not tell the " +
  "customer the order has not shipped; say you will check with the team, or hand off.";

function registerOrderTools(server) {
  server.registerTool(
    "wake_get_order",
    {
      description:
        "Get an order by the number the customer sees: status (the store's own status name), " +
        "items with options, totals in BRL, payments (method, installments, card brand; the " +
        "boleto link or Pix code while still unpaid), shipping method, delivery address, " +
        "tracking codes, nota fiscal, status history and a supportSummary (isPaid, " +
        "awaitingPayment, isCancelled, dispatched, deliveredAt, stale tracking). Pass the email " +
        "or phone the customer gave unless they are already verified.",
      inputSchema: ORDER_REF,
      annotations: READ,
    },
    async (args, extra) => {
      try {
        const order = await resolveOrderFor(args, extra);
        const [names, methodNames, history, shipments] = await Promise.all([
          statusNames(),
          paymentMethodNames(),
          getStatusHistory(order.pedidoId),
          getShipments(order.pedidoId),
        ]);
        const result = enrichOrder(order, { names, methodNames, history, shipments });
        if (shipments === null) result.next = NO_TRACKING_ACCESS;
        return ok(result);
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "wake_get_order_tracking",
    {
      description:
        "Where is my order: the order's status plus each shipment's carrier, tracking code, " +
        "tracking link, shipped / delivered / estimated delivery dates and the nota fiscal " +
        "(number, access key, link). No tracking code means the store has not shipped or not " +
        "recorded it yet.",
      inputSchema: ORDER_REF,
      annotations: READ,
    },
    async (args, extra) => {
      try {
        const order = await resolveOrderFor(args, extra);
        const [names, shipments] = await Promise.all([statusNames(), getShipments(order.pedidoId)]);
        const status = names[order.situacaoPedidoId] || {};
        const withCode = (shipments || []).filter((s) => s.trackingCode || s.trackingUrl);
        let next = null;
        if (shipments === null) next = NO_TRACKING_ACCESS;
        else if (!withCode.length) {
          next =
            "No tracking code yet. Tell the customer the order has not shipped (or the store has " +
            "not added the code) and what the current status means.";
        } else if (withCode.some((s) => !s.trackingUrl)) {
          next =
            "Give the customer the tracking code to check on the carrier's site (Correios codes " +
            "look like AA123456789BR).";
        }
        return ok({
          number: order.pedidoId,
          status: status.name ?? null,
          statusId: order.situacaoPedidoId ?? null,
          estimatedDelivery: validDate(order.dataEstimadaEntrega),
          shipments: shipments || [],
          next,
        });
      } catch (err) {
        return fail(err);
      }
    },
  );
}

module.exports = { registerOrderTools, ORDER_REF };
