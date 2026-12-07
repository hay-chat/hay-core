/**
 * Order tools: rich reads, narrow bounded writes.
 *
 *   loja_integrada_get_order                  GET /v1/pedido/{n} + status history + Enviali tracking
 *   loja_integrada_get_order_tracking         shipments of an order with carrier events
 *   loja_integrada_cancel_order               PUT /v1/situacao/pedido/{n} {pedido_cancelado}   pre-dispatch only
 *   loja_integrada_request_cancellation       PUT /v1/situacao/pedido/{n} {cancelamento_solicitado}
 *
 * No store-wide order browsing on purpose: a customer-facing agent only sees
 * orders whose owner it has matched (email or phone, or a verified customer;
 * a CPF/CNPJ is checked in addition, never instead). Money statuses (pago, devolvido) are never set from here: the
 * payment provider moves money and sets them.
 */

const { z } = require("zod");
const { SHOPPER_EMAIL_HINT, SHOPPER_PHONE_HINT } = require("@hay/plugin-sdk/identity");
const { liApi } = require("../lib/client");
const { ok, fail, toolError, READ, WRITE, DESTRUCTIVE } = require("../lib/format");
const {
  STATUS_MEANING,
  CANCELLABLE,
  CANCELLATION_REQUESTABLE,
  resolveOrderFor,
  getStatusHistory,
  getShipments,
  dispatchState,
  isPaid,
  enrichOrder,
} = require("../lib/orders");

const ORDER_REF = {
  order_number: z
    .string()
    .min(1)
    .describe('The order number the customer sees, e.g. "1042" or "#1042".'),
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

const HOW_REFUNDS_WORK =
  "The Loja Integrada API cannot return money. The store refunds through the payment " +
  "provider (Pagali, Mercado Pago, PagBank and others) in that provider's panel.";

/** Change the order's status; the API answers with the new status. */
async function setStatus(numero, codigo) {
  return liApi("PUT", `/v1/situacao/pedido/${numero}`, { body: { codigo } });
}

function registerOrderTools(server) {
  server.registerTool(
    "loja_integrada_get_order",
    {
      description:
        "Get an order by the number the customer sees: status (situação) and what it means, " +
        "items, totals in BRL, payments (method, card brand, installments, amount paid), " +
        "shipping method, tracking codes with carrier events, status history and a " +
        "supportSummary (isPaid, awaitingPayment, isCancellable, dispatched, shippedAt, " +
        "deliveredAt, stale tracking). Pass the email or phone the customer gave unless they " +
        "are already verified.",
      inputSchema: ORDER_REF,
      annotations: READ,
    },
    async (args, extra) => {
      try {
        const order = await resolveOrderFor(args, extra);
        const [history, shipments] = await Promise.all([
          getStatusHistory(order.numero),
          getShipments(order),
        ]);
        return ok(enrichOrder(order, { history, shipments }));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "loja_integrada_get_order_tracking",
    {
      description:
        "Where is my order: the order's status plus each shipment's method, delivery time in " +
        "days, tracking code and, for Enviali labels, the carrier's latest events. No tracking " +
        "code means the store has not shipped or not recorded it yet.",
      inputSchema: ORDER_REF,
      annotations: READ,
    },
    async (args, extra) => {
      try {
        const order = await resolveOrderFor(args, extra);
        const shipments = await getShipments(order);
        const code = order.situacao?.codigo ?? null;
        const anyCode = shipments.some((s) => s.trackingCode);
        return ok({
          number: order.numero,
          status: code,
          statusMeaning: STATUS_MEANING[code] ?? null,
          shipments,
          next: anyCode
            ? shipments.some((s) => s.trackingCode && !s.carrierTracking)
              ? "Carrier events are only available for Enviali labels. For other codes, give the " +
                "customer the tracking code to check on the carrier's site (Correios codes look " +
                "like AA123456789BR)."
              : null
            : "No tracking code yet. Tell the customer the order has not shipped (or the store " +
              "has not added the code) and what the current status means.",
        });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "loja_integrada_cancel_order",
    {
      description:
        "Cancel an order that has not left the store (WRITE): only while it is placed, awaiting " +
        "payment, paid, in production or being packed, and has no tracking code. Sets the " +
        "status to Pedido Cancelado; Loja Integrada may email the customer. Cancelling does NOT " +
        "refund: for a paid order pass confirm_paid_cancellation=true and tell the customer the " +
        "store returns the money through the payment provider.",
      inputSchema: {
        ...ORDER_REF,
        confirm_paid_cancellation: z
          .boolean()
          .optional()
          .describe(
            "Required (true) when the order is paid: acknowledges that cancelling does not refund.",
          ),
      },
      annotations: DESTRUCTIVE,
    },
    async (args, extra) => {
      try {
        const order = await resolveOrderFor(args, extra);
        const code = order.situacao?.codigo;
        if (order.situacao?.cancelado || code === "pedido_cancelado") {
          throw toolError("PRECONDITION", `Order #${order.numero} is already cancelled.`);
        }
        const { dispatched, reason } = dispatchState(order);
        if (dispatched || !CANCELLABLE.has(code)) {
          throw toolError(
            "PRECONDITION",
            `Order #${order.numero} can no longer be cancelled here: ` +
              `${reason || STATUS_MEANING[code] || `its status is ${code}`}. ` +
              (code === "faturado"
                ? "It is invoiced; record the request with loja_integrada_request_cancellation so the store can cancel the nota fiscal."
                : "Offer a return instead, or hand off to the store team."),
          );
        }
        const paid = isPaid(order);
        if (paid && args.confirm_paid_cancellation !== true) {
          throw toolError(
            "PRECONDITION",
            `Order #${order.numero} is paid (R$ ${order.valor_total}). Cancelling will NOT refund ` +
              "it. Tell the customer the store returns the money separately, then retry with " +
              "confirm_paid_cancellation=true.",
          );
        }

        const updated = await setStatus(order.numero, "pedido_cancelado");
        return ok({
          status: "CANCELLED",
          number: order.numero,
          orderStatus: updated?.codigo ?? "pedido_cancelado",
          customerNotified: updated?.notificar_comprador ?? null,
          moneyMoved: false,
          summary: `Order #${order.numero} is cancelled.`,
          detail: paid
            ? `No money was moved. ${HOW_REFUNDS_WORK} Hand off to the team so they refund it.`
            : "No payment had been confirmed, so nothing needs refunding.",
        });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "loja_integrada_request_cancellation",
    {
      description:
        "Record that the customer wants to cancel (WRITE): sets the order status to " +
        "Cancelamento Solicitado so the store team sees it and decides. Use it when the order " +
        "is invoiced, when the store reviews cancellations itself, or when you cannot cancel " +
        "directly. Not for orders already shipped, delivered or cancelled. Moves no money.",
      inputSchema: ORDER_REF,
      annotations: WRITE,
    },
    async (args, extra) => {
      try {
        const order = await resolveOrderFor(args, extra);
        const code = order.situacao?.codigo;
        if (code === "cancelamento_solicitado") {
          return ok({
            number: order.numero,
            orderStatus: code,
            alreadyRequested: true,
            summary: `A cancellation was already requested for order #${order.numero}; the store team will review it.`,
          });
        }
        const { dispatched, reason } = dispatchState(order);
        if (dispatched || !CANCELLATION_REQUESTABLE.has(code)) {
          throw toolError(
            "PRECONDITION",
            `A cancellation cannot be requested for order #${order.numero}: ` +
              `${reason || STATUS_MEANING[code] || `its status is ${code}`}. ` +
              "If it was shipped or delivered, offer a return or hand off to the store team.",
          );
        }
        const updated = await setStatus(order.numero, "cancelamento_solicitado");
        return ok({
          number: order.numero,
          orderStatus: updated?.codigo ?? "cancelamento_solicitado",
          alreadyRequested: false,
          moneyMoved: false,
          summary:
            `Cancellation requested for order #${order.numero}. The store team will review it` +
            (isPaid(order) ? " and refund through the payment provider if they cancel." : "."),
        });
      } catch (err) {
        return fail(err);
      }
    },
  );
}

module.exports = { registerOrderTools, ORDER_REF };
