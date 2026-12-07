/**
 * Dispute status (read only). Answering a dispute (accept claim, offer,
 * evidence) cannot be taken back and stays with the team in PayPal's
 * Resolution Center: no tool here writes to a dispute.
 *
 *   paypal_get_dispute   GET /v1/customer/disputes/{id}
 *                        GET /v1/customer/disputes?disputed_transaction_id=
 *
 * @see https://developer.paypal.com/docs/api/customer-disputes/v1/
 */

const { z } = require("zod");
const { toolError, toolErrorResult } = require("@hay/plugin-sdk/tool-errors");
const { paypalApi, PayPalApiError } = require("../lib/client");

const MAX_DISPUTES = 5;

const ok = (payload) => ({ content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] });

/** dispute.reason → words the agent can use. */
const REASONS = {
  MERCHANDISE_OR_SERVICE_NOT_RECEIVED: "item or service not received",
  MERCHANDISE_OR_SERVICE_NOT_AS_DESCRIBED: "item or service not as described",
  UNAUTHORISED: "payment not authorised by the account holder",
  CREDIT_NOT_PROCESSED: "refund or credit not processed",
  DUPLICATE_TRANSACTION: "charged twice",
  INCORRECT_AMOUNT: "wrong amount charged",
  PAYMENT_BY_OTHER_MEANS: "paid by other means",
  CANCELED_RECURRING_BILLING: "cancelled subscription still charged",
  PROBLEM_WITH_REMITTANCE: "problem with the payment",
  OTHER: "other",
};

/** What the agent may say for each dispute.status. Never predicts the outcome. */
function statusNote(d) {
  switch (d.status) {
    case "WAITING_FOR_SELLER_RESPONSE":
      return (
        "PayPal is waiting for the business to respond" +
        (d.sellerResponseDueDate ? ` (by ${d.sellerResponseDueDate})` : "") +
        ". The team handles it in PayPal; do not promise an outcome."
      );
    case "WAITING_FOR_BUYER_RESPONSE":
      return (
        "PayPal is waiting for the customer to respond in their PayPal account" +
        (d.buyerResponseDueDate ? ` (by ${d.buyerResponseDueDate})` : "") +
        ". Point them to the case in PayPal's Resolution Center."
      );
    case "UNDER_REVIEW":
      return "PayPal is reviewing the case and will decide. Do not promise an outcome.";
    case "RESOLVED":
      return d.outcome
        ? `The case is closed: ${d.outcome}.`
        : "The case is closed. Check paypal_get_payment for any refund.";
    default:
      return "The case is open in PayPal. The team handles it; do not promise an outcome.";
  }
}

function normalizeDispute(d) {
  const amount = d.dispute_amount || {};
  const outcome = d.dispute_outcome?.outcome_code || null;
  const out = {
    disputeId: d.dispute_id,
    status: d.status || null,
    reason: REASONS[d.reason] || (d.reason ? String(d.reason).toLowerCase() : null),
    stage: d.dispute_life_cycle_stage || null,
    amount: amount.value !== undefined ? Number(amount.value) : null,
    currency: amount.currency_code || null,
    createdAt: d.create_time || null,
    updatedAt: d.update_time || null,
    sellerResponseDueDate: d.seller_response_due_date || null,
    buyerResponseDueDate: d.buyer_response_due_date || null,
    outcome: outcome ? String(outcome).toLowerCase().replace(/_/g, " ") : null,
    refundedInDispute: d.dispute_outcome?.amount_refunded
      ? Number(d.dispute_outcome.amount_refunded.value)
      : null,
    transactionIds: (d.disputed_transactions || [])
      .map((t) => t.seller_transaction_id)
      .filter(Boolean),
  };
  return { ...out, note: statusNote(out) };
}

/**
 * Disputes on a transaction that are not resolved yet, in short form. An app
 * without the Disputes feature (403) or an unknown id reads as none: PayPal
 * itself still refuses a partial refund on a disputed payment.
 */
async function openDisputesFor(transactionId) {
  let res;
  try {
    res = await paypalApi("GET", "/v1/customer/disputes", {
      query: { disputed_transaction_id: transactionId },
    });
  } catch (err) {
    if (err instanceof PayPalApiError && [400, 403, 404].includes(err.status)) return [];
    throw err;
  }
  return (res?.items || [])
    .filter((d) => d.status !== "RESOLVED")
    .map((d) => ({ disputeId: d.dispute_id, status: d.status, reason: REASONS[d.reason] || d.reason || null }));
}

function registerDisputeTools(server) {
  server.registerTool(
    "paypal_get_dispute",
    {
      description:
        "Check a PayPal dispute or chargeback: status (open, waiting for the business, waiting " +
        "for the customer, under review, resolved), reason, stage (inquiry, chargeback…), " +
        "amount, response due dates and outcome. Pass the dispute id (PP-D-…) or the payment's " +
        "transaction id to see all its disputes. Read only: responding to a dispute is done by " +
        "the team in PayPal.",
      inputSchema: {
        dispute_id: z.string().trim().optional().describe('PayPal dispute id, e.g. "PP-D-27803".'),
        payment_id: z
          .string()
          .trim()
          .optional()
          .describe("Transaction id of the disputed PayPal payment (17 letters/digits)."),
      },
    },
    async ({ dispute_id, payment_id }) => {
      try {
        if (dispute_id) {
          try {
            const d = await paypalApi("GET", `/v1/customer/disputes/${encodeURIComponent(dispute_id.toUpperCase())}`);
            return ok({ found: true, disputes: [normalizeDispute(d)] });
          } catch (err) {
            if (err instanceof PayPalApiError && [400, 404].includes(err.status)) {
              throw toolError("NOT_FOUND", `PayPal has no dispute ${dispute_id}. Check the id (it looks like PP-D-12345).`);
            }
            throw err;
          }
        }
        if (!payment_id) throw toolError("BAD_INPUT", "Pass dispute_id or payment_id.");
        const res = await paypalApi("GET", "/v1/customer/disputes", {
          query: { disputed_transaction_id: payment_id.toUpperCase() },
        });
        const items = (res?.items || []).slice(0, MAX_DISPUTES);
        if (!items.length) {
          return ok({ found: false, message: `PayPal has no dispute on payment ${payment_id}.` });
        }
        const disputes = await Promise.all(
          items.map((d) => paypalApi("GET", `/v1/customer/disputes/${encodeURIComponent(d.dispute_id)}`)),
        );
        return ok({ found: true, disputes: disputes.map(normalizeDispute) });
      } catch (err) {
        return toolErrorResult(err);
      }
    },
  );
}

module.exports = { registerDisputeTools, openDisputesFor, normalizeDispute };
