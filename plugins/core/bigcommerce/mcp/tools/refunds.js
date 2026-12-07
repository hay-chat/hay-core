/**
 * Refund tools.
 *
 *   bigcommerce_calculate_refund   POST /v3/orders/{id}/payment_actions/refund_quotes   (read: a quote changes nothing)
 *   bigcommerce_create_refund      quote, then POST /v3/orders/{id}/payment_actions/refunds   (held: refund)
 *
 * See lib/refunds.js for the rules and doc links. The refund POST is never
 * replayed: after a timeout or 5xx the tool answers OUTCOME_UNKNOWN and the
 * agent checks the refunded amount with bigcommerce_get_order.
 */

const { z } = require("zod");
const { bcApi, unwrap } = require("../lib/client");
const { ok, fail, toolError, money, READ, DESTRUCTIVE } = require("../lib/format");
const {
  getOrder,
  assertOrderReadable,
  assertMayChangeOrders,
  assertOrderOwner,
  orderDetails,
} = require("../lib/orders");
const { planRefund, describePlan } = require("../lib/refunds");
const { ORDER_NUMBER, SHOPPER_IDENTITY } = require("./orders");

const REFUND_INPUT = {
  order_number: ORDER_NUMBER,
  items: z
    .array(
      z.object({
        sku: z.string().optional().describe("SKU of the item, from bigcommerce_get_order."),
        order_product_id: z
          .number()
          .int()
          .optional()
          .describe("orderProductId of the line, from bigcommerce_get_order."),
        quantity: z.number().int().min(1).describe("Units to refund."),
      }),
    )
    .optional()
    .describe("Items to refund. Tax is worked out by BigCommerce."),
  refund_shipping: z.boolean().optional().describe("Also refund the order's shipping charge."),
  amount: z
    .number()
    .positive()
    .optional()
    .describe(
      "A custom order-level amount (e.g. a goodwill partial refund), in the order's currency.",
    ),
  reason: z
    .string()
    .max(500)
    .optional()
    .describe("Why the money is refunded, in a short sentence."),
};

function registerRefundTools(server) {
  server.registerTool(
    "bigcommerce_calculate_refund",
    {
      description:
        "Work out a refund without making it: the amount (with tax) BigCommerce would refund " +
        "for the given items, shipping and/or custom amount, and the payment it goes back to. " +
        "Use it to confirm the amount with the customer before bigcommerce_create_refund.",
      inputSchema: { ...REFUND_INPUT, ...SHOPPER_IDENTITY },
      annotations: READ,
    },
    async (args, extra) => {
      try {
        const order = await getOrder(args.order_number);
        await assertOrderReadable(order, extra, args);
        const plan = await planRefund(order, await orderDetails(order), args);
        return ok({ ...describePlan(order, plan), moneyMovedByThisCall: false });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "bigcommerce_create_refund",
    {
      description:
        "Refund a paid order to the customer's original payment (WRITE, moves money, held for " +
        "approval). Only for the verified customer who placed the order (or staff). Refund " +
        "items, the shipping charge and/or a custom amount, never more than is left to refund. " +
        "Run bigcommerce_calculate_refund first and confirm the amount with the customer.",
      inputSchema: REFUND_INPUT,
      annotations: DESTRUCTIVE,
    },
    async (args, extra) => {
      try {
        assertMayChangeOrders(extra);
        const order = await getOrder(args.order_number);
        await assertOrderOwner(order, extra);
        const plan = await planRefund(order, await orderDetails(order), args);
        if (!plan.method) {
          throw toolError(
            "PRECONDITION",
            `BigCommerce offers no online refund for order #${order.id} (only offline or store ` +
              "credit). Nothing was refunded; hand the refund to the store team.",
            { details: { reason: "NO_ONLINE_REFUND_METHOD" } },
          );
        }
        const refund =
          unwrap(
            await bcApi("POST", `/v3/orders/${order.id}/payment_actions/refunds`, {
              body: {
                items: plan.items,
                payments: plan.method.map((p) => ({
                  provider_id: p.provider_id,
                  amount: p.amount,
                  offline: false,
                })),
              },
            }),
          ) || {};
        const declined = (refund.payments || []).filter((p) => p && p.is_declined);
        if (declined.length) {
          throw toolError(
            "PROVIDER_REFUSED",
            `The payment gateway declined the refund for order #${order.id}: ` +
              (declined
                .map((p) => p.declined_message)
                .filter(Boolean)
                .join("; ") || "no reason given") +
              ". Tell the customer and hand the refund to the store team.",
            { details: { refundId: refund.id ?? null } },
          );
        }
        const amount = money(refund.total_amount ?? plan.total, plan.currency);
        return ok({
          status: "REFUND_SCHEDULED",
          orderNumber: order.id,
          refundId: refund.id ?? null,
          amount,
          moneyMovedByThisCall: true,
          detail:
            "BigCommerce sends the refund to the payment gateway asynchronously; the customer " +
            "sees it on their statement within the card issuer's usual time. Refunded items are " +
            "not put back in stock.",
          summary:
            `Refund of ${amount.amount} ${amount.currency || ""} scheduled for order #${order.id}.`.replace(
              /\s+\./,
              ".",
            ),
        });
      } catch (err) {
        return fail(err);
      }
    },
  );
}

module.exports = { registerRefundTools };
