/**
 * The payment_provider contract tools for Pagar.me
 * (@hay/plugin-sdk/payment-provider, README.md there).
 *
 *   pagarme_get_payment     GET    /charges/{id}
 *   pagarme_find_payments   GET    /charges/{id}, /orders/{id}, /orders?code=, /charges?code=
 *   pagarme_resend_payment  GET    /charges/{id}   (identity-gated Pix code / boleto line)
 *   pagarme_refund          DELETE /charges/{id}   (bounded, idempotent)
 *   pagarme_refund_status   GET    /charges/{id}
 *
 * A refund is a (partial) cancel of the charge: DELETE /charges/{id} with an
 * optional `amount` in cents, omitted = the whole charge. The same call refunds
 * a boleto: the request takes only `amount` and `reason` (no payer bank account;
 * the official client's CreateCancelChargeRequest has none either), and the docs'
 * "Estorno de boleto" example answers with last_transaction pending_refund.
 * @see https://docs.pagar.me/reference/cancelar-cobrança
 * The idempotency header name (`idempotency-key`) is the one Pagar.me's own
 * API client sends on cancelCharge (github.com/pagarme/pagarme-core-api-php,
 * ChargesController); the reference page does not document it.
 */

const { z } = require("zod");
const { toolError, toolErrorResult } = require("@hay/plugin-sdk/tool-errors");
const { matchIdentity, hasIdentity } = require("@hay/plugin-sdk/identity");
const {
  toCents,
  fromCents,
  refundBound,
  refundIdempotencyKey,
  findDuplicateRefund,
} = require("@hay/plugin-sdk/payment-provider");
const { pagarmeApi, PagarmeApiError } = require("../lib/client");
const {
  PROVIDER,
  normalizePayment,
  refundedCents,
  paidCents,
  payerIdentity,
  paymentInstructions,
  candidateReferences,
} = require("../lib/payments");

const MAX_LOOKUPS = 10;
/** How recent a refund must be to count as possibly this same request (the contract's window). */
const DUPLICATE_WINDOW_MS = 10 * 60 * 1000;

const ok = (payload) => ({ content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] });

const PAYMENT_ID = z
  .string()
  .trim()
  .regex(/^ch_[A-Za-z0-9]+$/, "A Pagar.me charge id looks like ch_XXXXXXXXXXXXXXXX")
  .describe(
    "Pagar.me charge id (ch_…). Get it from pagarme_find_payments or pagarme_find_customer.",
  );

async function getCharge(chargeId) {
  return pagarmeApi("GET", `/charges/${encodeURIComponent(chargeId)}`);
}

/** Fetch a charge, or null when Pagar.me has no such charge (not every id on an order is one). */
async function getChargeIfExists(chargeId) {
  try {
    return await getCharge(chargeId);
  } catch (err) {
    if (err instanceof PagarmeApiError && [400, 404].includes(err.status)) return null;
    throw err;
  }
}

/** Agent-facing note for one refund, by status and method. Never states a legal deadline. */
function refundNote(refund, method) {
  if (refund.status === "pending") {
    return (
      "Pagar.me accepted the refund and is waiting for it to be confirmed" +
      (method === "pix" ? " by the bank" : method === "boleto" ? " (transfer to the payer)" : "") +
      ". Tell the customer it is being processed; do not say the money has arrived."
    );
  }
  if (refund.status === "failed") {
    return "Pagar.me did not complete this refund. Hand off to the store team.";
  }
  if (method === "card") {
    return (
      `Pagar.me completed the card refund on ${refund.createdAt || "the date shown"}. When it ` +
      "shows on the statement depends on the customer's card issuer: do not promise a date."
    );
  }
  return "Pagar.me completed the refund to the payer.";
}

/** The refund a DELETE /charges/{id} response describes. */
function refundFromResponse(charge, amountCents) {
  const p = normalizePayment(charge);
  const tx = charge.last_transaction || {};
  const latest = p.refunds[0];
  return {
    refundId: tx.id ? String(tx.id) : null,
    // Without a refund state on the response, the honest answer is pending.
    status: latest?.status || "pending",
    providerStatus: tx.status || charge.status || null,
    amount: fromCents(amountCents),
    createdAt: charge.canceled_at || tx.updated_at || null,
  };
}

function registerPaymentTools(server) {
  server.registerTool(
    "pagarme_get_payment",
    {
      description:
        "Get one Pagar.me charge: status (pending, paid, refunded, failed, in_dispute…), method " +
        "(pix, boleto, card), amount, paid, refunded and refundable amounts, Pix expiry or boleto " +
        "due date, card brand and last digits, the decline reason of a failed card, and refunds. " +
        "Does not return the Pix code or boleto line: use pagarme_resend_payment for that.",
      inputSchema: { payment_id: PAYMENT_ID },
    },
    async ({ payment_id }) => {
      try {
        return ok(normalizePayment(await getCharge(payment_id)));
      } catch (err) {
        return toolErrorResult(err);
      }
    },
  );

  server.registerTool(
    "pagarme_find_payments",
    {
      description:
        "Find the Pagar.me charges behind a store order. Pass what the order tool returned " +
        "(payment or transaction ids: Pagar.me charge ids ch_…, order ids or_…) and/or the store " +
        "order id or number, which is searched as the order code sent to Pagar.me. found=false " +
        "means Pagar.me has no charge for it (another provider took the money, or the order was " +
        "never paid there).",
      inputSchema: {
        payment_ids: z
          .array(z.string())
          .max(MAX_LOOKUPS)
          .optional()
          .describe("Charge ids, Pagar.me order ids or references from the order tool."),
        order_id: z
          .string()
          .optional()
          .describe("Store order id or number (searched as the Pagar.me order/charge code)."),
      },
    },
    async ({ payment_ids, order_id }) => {
      try {
        const { chargeIds, orderIds, codes } = candidateReferences({
          paymentIds: payment_ids,
          orderId: order_id,
        });
        if (!chargeIds.length && !orderIds.length && !codes.length) {
          throw toolError("BAD_INPUT", "Pass payment_ids or order_id from the order.");
        }
        const found = new Map();
        const wanted = new Set(chargeIds);

        for (const orderId of orderIds.slice(0, MAX_LOOKUPS)) {
          try {
            const order = await pagarmeApi("GET", `/orders/${encodeURIComponent(orderId)}`);
            for (const c of order?.charges || []) wanted.add(String(c.id));
          } catch (err) {
            if (!(err instanceof PagarmeApiError && [400, 404].includes(err.status))) throw err;
          }
        }
        for (const code of codes.slice(0, MAX_LOOKUPS)) {
          const orders = await pagarmeApi("GET", "/orders", { query: { code, size: 10 } });
          for (const order of orders?.data || []) {
            for (const c of order.charges || []) wanted.add(String(c.id));
          }
          const charges = await pagarmeApi("GET", "/charges", { query: { code, size: 10 } });
          for (const c of charges?.data || []) found.set(String(c.id), c);
        }
        for (const id of [...wanted].filter((id) => !found.has(id)).slice(0, MAX_LOOKUPS)) {
          const charge = await getChargeIfExists(id);
          if (charge) found.set(String(charge.id), charge);
        }

        const payments = [...found.values()]
          .map(normalizePayment)
          .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
        return ok({ found: payments.length > 0, payments });
      } catch (err) {
        return toolErrorResult(err);
      }
    },
  );

  server.registerTool(
    "pagarme_resend_payment",
    {
      description:
        "Get the Pix copy-paste code (with its QR image link) or the boleto line (with its page) " +
        "of an UNPAID Pagar.me charge so the customer can pay. Requires the email or phone the " +
        "customer gave you, which must match the customer on the charge; nothing is returned " +
        "otherwise. Send the code, line or link as returned. found=false means there is nothing " +
        "valid to send (paid, cancelled, expired Pix or overdue boleto): send the store's payment " +
        "link with its own tool, or hand off.",
      inputSchema: {
        payment_id: PAYMENT_ID,
        email: z.string().optional().describe("Email the customer gave you in this conversation."),
        phone: z.string().optional().describe("Phone the customer gave you in this conversation."),
      },
    },
    async (args) => {
      try {
        if (!hasIdentity(args)) {
          throw toolError(
            "BAD_INPUT",
            "Ask the customer for the email or phone used to pay first; payment details are only " +
              "shared after it matches.",
          );
        }
        const charge = await getCharge(args.payment_id);
        const onCharge = payerIdentity(charge);
        if (!onCharge.emails.length && !onCharge.phones.length) {
          throw toolError(
            "PRECONDITION",
            "Pagar.me has no customer email or phone on this charge, so the code cannot be " +
              "shared from here. Use the store's own resend tool (it checks the order) or hand off.",
            { details: { reason: "NO_PAYER_IDENTITY" } },
          );
        }
        const matchedBy = matchIdentity(onCharge, args);
        if (!matchedBy) {
          throw toolError(
            "PRECONDITION",
            "The email/phone given does not match the customer on this charge. Do not share " +
              "payment details; ask the customer to confirm the email used to pay.",
            { details: { reason: "IDENTITY_MISMATCH" } },
          );
        }
        const p = normalizePayment(charge);
        const base = {
          paymentId: p.paymentId,
          matchedBy,
          status: p.status,
          method: p.method,
          amount: p.amount,
          currency: p.currency,
        };
        if (p.status !== "pending") {
          return ok({
            ...base,
            found: false,
            message:
              p.status === "paid" || p.status === "partially_refunded"
                ? "This charge is already paid."
                : `This charge is ${p.status}; it can no longer be paid.`,
          });
        }
        const { pixCopyPaste, boletoLine, paymentUrl, expiresAt } = paymentInstructions(charge);
        const expires = Date.parse(expiresAt || "");
        if (Number.isFinite(expires) && expires <= Date.now()) {
          return ok({
            ...base,
            found: false,
            expiresAt,
            message:
              (p.method === "boleto"
                ? "The boleto is past its due date."
                : "The Pix code expired.") +
              " Send the store's payment link with its own tool (it lets the customer pay again), " +
              "or hand off.",
          });
        }
        if (!pixCopyPaste && !boletoLine && !paymentUrl) {
          return ok({
            ...base,
            found: false,
            message:
              "Pagar.me returned no Pix code, boleto or link for this charge (card charges have " +
              "none). Hand off.",
          });
        }
        return ok({ ...base, found: true, pixCopyPaste, boletoLine, paymentUrl, expiresAt });
      } catch (err) {
        return toolErrorResult(err);
      }
    },
  );

  server.registerTool(
    "pagarme_refund",
    {
      description:
        "Refund a paid Pagar.me charge, in full (no amount) or in part. Never more than what is " +
        "still refundable; a repeated call does not refund twice. A Pix or boleto refund often " +
        "comes back status=pending: tell the customer it is being processed, not that the money " +
        "arrived. Within minutes of another refund on the same charge it refuses " +
        "(RECENT_REFUND_UNCLEAR): check pagarme_refund_status first. On an OUTCOME_UNKNOWN " +
        "error, call pagarme_refund_status before retrying.",
      inputSchema: {
        payment_id: PAYMENT_ID,
        amount: z
          .number()
          .positive()
          .optional()
          .describe(
            "Amount to refund in the charge currency (e.g. 49.90). Omit for the full remaining amount.",
          ),
        currency: z
          .string()
          .regex(/^[A-Za-z]{3}$/)
          .describe(
            'The charge\'s currency code (e.g. "BRL"), as pagarme_get_payment shows it. The ' +
              "person approving the refund sees the amount in it; a different currency is refused.",
          ),
      },
    },
    async ({ payment_id, amount, currency }) => {
      try {
        const charge = await getCharge(payment_id);
        const p = normalizePayment(charge);
        const chargeCurrency = String(charge.currency || "").toUpperCase();
        if (chargeCurrency && currency.toUpperCase() !== chargeCurrency) {
          throw toolError(
            "BAD_INPUT",
            `This charge is in ${chargeCurrency}, not ${currency}. Pass currency "${chargeCurrency}".`,
            { details: { reason: "CURRENCY_MISMATCH", currency: chargeCurrency } },
          );
        }
        if (p.status === "in_dispute") {
          throw toolError(
            "PRECONDITION",
            "This charge has a chargeback; Pagar.me blocks refunds on it. Hand off.",
            { details: { reason: "DISPUTE_OPEN" } },
          );
        }
        if (p.status === "refunded") {
          throw toolError("PRECONDITION", "This charge has already been fully refunded.", {
            details: { reason: "ALREADY_REFUNDED" },
          });
        }
        if (p.status !== "paid" && p.status !== "partially_refunded") {
          throw toolError(
            "PRECONDITION",
            `This charge is ${p.status}, so there is no money to refund. Hand off if the ` +
              "customer was charged.",
            { details: { reason: "NOT_PAID", providerStatus: charge.status } },
          );
        }
        const requestedCents = amount === undefined ? null : toCents(amount);
        if (amount !== undefined && requestedCents === null) {
          throw toolError("BAD_INPUT", "The refund amount must be a number.");
        }
        const refundedBefore = refundedCents(charge);
        const bound = refundBound({
          paidCents: paidCents(charge),
          refundedCents: refundedBefore,
          requestedCents,
        });

        // Pagar.me reports one aggregated refund (the total refunded, latest date), not each
        // refund. An aggregate equal to this amount is this request already made; any other
        // refund inside the window cannot be told apart from a retry of this one.
        const now = Date.now();
        const refunds = p.refunds.map((r) => ({ ...r, amountCents: toCents(r.amount) }));
        const duplicate = findDuplicateRefund(refunds, bound.amountCents, {
          now,
          windowMs: DUPLICATE_WINDOW_MS,
        });
        const recent = refunds.find((r) => {
          const created = Date.parse(r.createdAt || "");
          return r.status !== "failed" && Number.isFinite(created) && now - created <= DUPLICATE_WINDOW_MS;
        });
        if (!duplicate && recent) {
          throw toolError(
            "PRECONDITION",
            "This charge was refunded in the last few minutes and Pagar.me only reports the " +
              "refunded total, so it is not clear whether this request repeats that one. Nothing " +
              "was refunded. Call pagarme_refund_status and check with the team before refunding " +
              "again.",
            {
              details: {
                reason: "RECENT_REFUND_UNCLEAR",
                refundedAmount: p.refundedAmount,
                requestedAmount: fromCents(bound.amountCents),
              },
            },
          );
        }
        if (duplicate) {
          return ok({
            paymentId: p.paymentId,
            alreadyRequested: true,
            refund: duplicate,
            note:
              "A refund of this amount was already requested minutes ago; no second refund was " +
              `made. ${refundNote(duplicate, p.method)}`,
          });
        }

        const idempotencyKey = refundIdempotencyKey({
          provider: PROVIDER,
          paymentId: p.paymentId,
          amountCents: bound.amountCents,
          refundedCentsBefore: refundedBefore,
        });
        // No body = cancel the whole charge (only while nothing was refunded before).
        const body = bound.full ? undefined : { amount: bound.amountCents };
        const updated = await pagarmeApi("DELETE", `/charges/${encodeURIComponent(payment_id)}`, {
          body,
          headers: { "idempotency-key": idempotencyKey },
        });
        const refund = refundFromResponse(updated || {}, bound.amountCents);
        return ok({
          paymentId: p.paymentId,
          method: p.method,
          refund,
          currency: p.currency,
          refundableAfter: fromCents(bound.remainingCents - bound.amountCents),
          note: refundNote(refund, p.method),
        });
      } catch (err) {
        return toolErrorResult(err);
      }
    },
  );

  server.registerTool(
    "pagarme_refund_status",
    {
      description:
        "Check the refund of a Pagar.me charge: status (pending, succeeded, failed), the total " +
        "refunded and the date, with a note on what to tell the customer. pending means " +
        "Pagar.me or the bank has not confirmed it yet. Pagar.me reports the refunded total and " +
        "the state of the latest refund, not each partial refund separately.",
      inputSchema: { payment_id: PAYMENT_ID },
    },
    async ({ payment_id }) => {
      try {
        const p = normalizePayment(await getCharge(payment_id));
        return ok({
          paymentId: p.paymentId,
          paymentStatus: p.status,
          method: p.method,
          currency: p.currency,
          refundedAmount: p.refundedAmount,
          refundableAmount: p.refundableAmount,
          refunds: p.refunds.map((r) => ({ ...r, note: refundNote(r, p.method) })),
          message: p.refunds.length ? undefined : "This charge has no refunds.",
        });
      } catch (err) {
        return toolErrorResult(err);
      }
    },
  );
}

module.exports = { registerPaymentTools, refundNote };
