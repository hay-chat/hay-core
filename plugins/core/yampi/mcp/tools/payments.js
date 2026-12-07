/**
 * Payment tools.
 *
 *   yampi_get_payment_instructions  the open Pix code / boleto link of an unpaid order
 *   yampi_refund_card_payment       PUT /checkout/transactions/{id}/payment/gateway/cancel
 *
 * Docs: https://docs.yampi.com.br/api-reference/pedidos/pedido/listar-pedidos (Transaction schema)
 *       https://docs.yampi.com.br/api-reference/checkout/transacoes/cancelar-uma-transacao-de-cartao-de-credito
 *
 * Refund honesty: the API can only cancel a whole credit-card transaction at
 * the gateway (a full refund or void). There is no partial refund and no Pix
 * or boleto refund endpoint; those are done by the merchant in the Yampi admin
 * or the gateway, and the tools say so instead of pretending.
 */

const { z } = require("zod");
const { yampiApi, unwrap } = require("../lib/client");
const { ok, fail, toolError, money, READ, DESTRUCTIVE } = require("../lib/format");
const {
  HOW_TO_REFUND_OTHER,
  resolveOrderFor,
  paymentInfo,
  refundableCardTransaction,
} = require("../lib/orders");
const { ORDER_REF } = require("./orders");

function registerPaymentTools(server) {
  server.registerTool(
    "yampi_get_payment_instructions",
    {
      description:
        "For an order still awaiting payment, get what the customer needs to pay: the Pix " +
        "copy-and-paste code and its expiry, or the boleto link, barcode and due date. Says " +
        "so when the order is already paid, cancelled, or the Pix/boleto has expired (then " +
        "the customer has to place the order again).",
      inputSchema: ORDER_REF,
      annotations: READ,
    },
    async (args, extra) => {
      try {
        const order = await resolveOrderFor(args, extra);
        const payment = paymentInfo(order);
        const base = { id: order.id, number: order.number, method: payment.method };
        if (payment.isPaid) {
          return ok({ ...base, state: "paid", summary: `Order #${order.number} is already paid.` });
        }
        if (!payment.awaitingPayment) {
          return ok({
            ...base,
            state: "not_awaiting_payment",
            transactionStatus: payment.transactionStatus,
            summary:
              `Order #${order.number} is not waiting for a payment ` +
              `(status: ${payment.transactionStatus || "unknown"}). Nothing to pay.`,
          });
        }
        if (payment.billet) {
          return ok({
            ...base,
            state: payment.billet.overdue ? "boleto_overdue" : "awaiting_boleto",
            boleto: payment.billet,
            summary: payment.billet.overdue
              ? `The boleto for order #${order.number} was due on ${payment.billet.dueDate}. ` +
                "Ask the store whether it can still be paid, or have the customer order again."
              : `Boleto for order #${order.number}: ${payment.billet.url || "(no link)"}, due ${payment.billet.dueDate}.`,
          });
        }
        if (payment.pix) {
          if (!payment.pix.code) {
            return ok({
              ...base,
              state: "awaiting_pix",
              pix: payment.pix,
              summary:
                `Order #${order.number} is waiting for a Pix payment, but the API did not return ` +
                "the Pix code. The customer can find it in the order confirmation email.",
            });
          }
          return ok({
            ...base,
            state: payment.pix.state === "expired" ? "pix_expired" : "awaiting_pix",
            pix: payment.pix,
            summary:
              payment.pix.state === "expired"
                ? `The Pix code for order #${order.number} expired; the customer has to order again.`
                : `Pix copy-and-paste code for order #${order.number} (expires ${payment.pix.expiresAt || "soon"}).`,
          });
        }
        return ok({
          ...base,
          state: "awaiting_payment",
          summary:
            `Order #${order.number} is waiting for payment by ${payment.methodName || payment.method || "an unknown method"}; ` +
            "there is no Pix code or boleto to resend.",
        });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "yampi_refund_card_payment",
    {
      description:
        "Refund an order's credit-card payment IN FULL by cancelling the card transaction at " +
        "the gateway (WRITE, moves money). Yampi has no partial refund and cannot refund Pix " +
        "or boleto through the API; for those the tool explains what the store must do. " +
        "Pass confirm_full_refund=true after telling the customer the whole amount is refunded.",
      inputSchema: {
        ...ORDER_REF,
        confirm_full_refund: z
          .boolean()
          .describe("Must be true: acknowledges the full card amount is refunded, not part of it."),
      },
      annotations: DESTRUCTIVE,
    },
    async (args, extra) => {
      try {
        const order = await resolveOrderFor(args, extra);
        const tx = refundableCardTransaction(order);
        if (!tx) {
          const payment = paymentInfo(order);
          throw toolError(
            "PRECONDITION",
            payment.isPaid
              ? `Order #${order.number} has no card payment that can still be cancelled. ${HOW_TO_REFUND_OTHER}`
              : `Order #${order.number} has no captured or authorized card payment to refund.`,
          );
        }
        const amount = money(tx.buyer_amount ?? tx.amount);
        if (args.confirm_full_refund !== true) {
          throw toolError(
            "PRECONDITION",
            `This refunds the full card payment of R$ ${amount.amount} on order #${order.number}; ` +
              "partial refunds are not possible. Confirm with the customer, then retry with " +
              "confirm_full_refund=true.",
          );
        }
        const cancelled = unwrap(
          await yampiApi("PUT", `/checkout/transactions/${tx.id}/payment/gateway/cancel`),
        );
        return ok({
          status: "REFUNDED",
          id: order.id,
          number: order.number,
          transactionId: tx.id,
          amount,
          transactionStatus: cancelled?.status ?? "cancelled",
          moneyMoved: true,
          summary:
            `The card payment of R$ ${amount.amount} on order #${order.number} was cancelled at ` +
            "the gateway. The refund shows on the customer's card statement according to the " +
            "card issuer's timing (often one or two statements).",
        });
      } catch (err) {
        return fail(err);
      }
    },
  );
}

module.exports = { registerPaymentTools };
