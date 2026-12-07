/**
 * Order tools — one rich read and one bounded, approval-held write.
 *
 *   bagy_get_order      GET /orders/{id}/complete                 (#dados-completo-do-pedido-get)
 *   bagy_cancel_order   GET /orders/{id}/complete + PUT /orders/cancel/{id}   (#cancelar-pedido-put)
 *
 * No store-wide order browsing on purpose: a customer-facing agent must only
 * see the orders of the customer it is talking to (bagy_list_customer_orders
 * lists a verified customer's own orders).
 */

const { z } = require("zod");
const { SHOPPER_EMAIL_HINT, SHOPPER_PHONE_HINT } = require("@hay/plugin-sdk/identity");
const { bagyApi } = require("../lib/client");
const { ok, fail, toolError, text, READ, DESTRUCTIVE } = require("../lib/format");
const {
  getOrderFor,
  getOrderForChange,
  statusOf,
  isCancelled,
  shippingOf,
  dispatchReason,
  paymentOf,
  describeOrder,
} = require("../lib/orders");

const CPF = z
  .string()
  .optional()
  .describe(
    'Optional CPF or CNPJ the customer gave, e.g. "123.456.789-09". Checked in addition to the ' +
      "email or phone, never instead.",
  );

/** What the shopper typed to show the order is theirs; matched against the order by the tool. */
const ORDER_REF = {
  order_number: z
    .string()
    .describe("The order number the customer sees, e.g. 1167 or #1167 (in Bagy it is the order id)."),
  email: z.string().optional().describe(SHOPPER_EMAIL_HINT),
  phone: z.string().optional().describe(SHOPPER_PHONE_HINT),
  cpf: CPF,
};

/** One sentence on where the order is, for the agent to relay. */
function trackingSummary(order) {
  const number = text(order.id);
  const shipping = shippingOf(order);
  if (isCancelled(order)) return `Order #${number} was cancelled.`;
  if (shipping.delivered) {
    return `Order #${number} was delivered${shipping.deliveredOn ? ` on ${shipping.deliveredOn}` : ""}.`;
  }
  if (shipping.trackingCode) {
    return (
      `Order #${number} shipped with ${shipping.carrier || "the carrier"}, tracking code ` +
      `${shipping.trackingCode}` +
      (shipping.trackingUrl ? ` (${shipping.trackingUrl})` : "") +
      (shipping.estimatedDelivery ? `, estimated delivery ${shipping.estimatedDelivery}` : "") +
      "."
    );
  }
  return (
    `Order #${number} has no tracking code yet (status "${statusOf(order).name}")` +
    (shipping.estimatedDelivery ? `; estimated delivery ${shipping.estimatedDelivery}` : "") +
    "."
  );
}

function assertCancellable(order) {
  const number = text(order.id);
  if (isCancelled(order)) {
    throw toolError("PRECONDITION", `Order #${number} is already cancelled.`);
  }
  if (statusOf(order).type === "closed") {
    throw toolError(
      "PRECONDITION",
      `Order #${number} is closed ("${statusOf(order).name}") and can no longer be cancelled. ` +
        "Hand the conversation to the team.",
    );
  }
  const reason = dispatchReason(order);
  if (reason) {
    throw toolError(
      "PRECONDITION",
      `Order #${number} can no longer be cancelled: ${reason}. It has left the store. ` +
        "Offer a return instead, or hand the conversation to the team.",
    );
  }
}

function registerOrderTools(server) {
  server.registerTool(
    "bagy_get_order",
    {
      description:
        "Get an order by the number the customer sees: status, items, totals, payment (method, " +
        "paid or not, payment link for unpaid orders), shipping and tracking (carrier, tracking " +
        "code and link, shipping date, estimated delivery, delivered), delivery address, a " +
        "one-line tracking summary and a supportSummary (isCancellable, isDispatched, isPaid). " +
        "The customer's email or phone must match the order unless they are already verified.",
      inputSchema: ORDER_REF,
      annotations: READ,
    },
    async (args, extra) => {
      try {
        // Order numbers are sequential: without this check anyone could walk them.
        const order = await getOrderFor(args, extra);
        return ok({ ...describeOrder(order), trackingSummary: trackingSummary(order) });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "bagy_cancel_order",
    {
      description:
        "Cancel an order that has not left the store (WRITE, held for approval). Only for the " +
        "verified customer the order belongs to, or the store team: a typed email, phone or " +
        "CPF is not enough. Refused once the order has a tracking code, a shipping date, a " +
        "shipped/delivered status, or is closed. Cancelling does NOT refund by itself: for a " +
        "paid order pass confirm_paid_cancellation=true after telling the customer the store " +
        "handles the refund.",
      inputSchema: {
        order_number: ORDER_REF.order_number,
        cpf: CPF,
        confirm_paid_cancellation: z
          .boolean()
          .optional()
          .describe(
            "Required (true) when the order is paid: acknowledges that cancelling does not " +
              "refund by itself.",
          ),
      },
      annotations: DESTRUCTIVE,
    },
    async (args, extra) => {
      try {
        const order = await getOrderForChange(args, extra);
        assertCancellable(order);
        const number = text(order.id);
        const payment = paymentOf(order);
        if (payment.paid && args.confirm_paid_cancellation !== true) {
          throw toolError(
            "PRECONDITION",
            `Order #${number} is paid (${order.total} BRL via ${payment.method || "the payment provider"}). ` +
              "Cancelling it will not refund it by itself. Tell the customer the store handles " +
              "the refund, then retry with confirm_paid_cancellation=true.",
          );
        }

        await bagyApi("PUT", `/orders/cancel/${number}`);

        return ok({
          cancelled: true,
          orderNumber: number,
          moneyMoved: false,
          summary:
            `Order #${number} was cancelled.` +
            (payment.paid
              ? " It was paid: the store refunds it through its payment provider; do not tell " +
                "the customer the money is back."
              : " No payment had been confirmed, so nothing needs refunding."),
          next: payment.paid ? "Hand the conversation to the team so they process the refund." : null,
        });
      } catch (err) {
        return fail(err);
      }
    },
  );
}

module.exports = { registerOrderTools };
