/**
 * The payment_provider contract tools for PagBank
 * (@hay/plugin-sdk/payment-provider, README.md there).
 *
 *   pagbank_get_payment     GET  /charges/{id} + /orders?charge_id=, or /orders/{id}
 *   pagbank_find_payments   GET  /orders/{id}, /orders?charge_id=, /charges/{id}
 *   pagbank_resend_payment  same reads   (identity-gated Pix code / boleto line)
 *   pagbank_refund          POST /charges/{id}/cancel   (bounded, idempotent)
 *   pagbank_refund_status   same reads as get_payment
 *
 * A refund is a full or partial cancel of a paid charge: POST
 * /charges/{id}/cancel with `amount.value` in cents. Partial refunds may repeat
 * while their sum stays within the paid amount.
 * @see https://developer.pagbank.com.br/reference/cancelar-pagamento
 * @see https://developer.pagbank.com.br/reference/consultar-pagamento
 * @see https://developer.pagbank.com.br/reference/consultar-pedido
 * @see https://developer.pagbank.com.br/reference/consultar-pedido-parametros
 *
 * Idempotency: PagBank documents idempotency keys as a request header
 * (docs/chaves-publicas-e-de-idempotencia) and names it `x-idempotency-key` on
 * its refund endpoints (reference/criar-estorno-de-pagamento); the cancel page
 * itself does not list the header. PagBank keeps no refund list with dates, so
 * the 10-minute duplicate check of the contract (findDuplicateRefund) has
 * nothing to compare against: the deterministic idempotency key and the
 * refund bound (paid minus refunded, re-read before every refund) do that job.
 */

const { z } = require("zod");
const { toolError, toolErrorResult } = require("@hay/plugin-sdk/tool-errors");
const { matchIdentity, hasIdentity } = require("@hay/plugin-sdk/identity");
const {
  toCents,
  fromCents,
  refundBound,
  refundIdempotencyKey,
} = require("@hay/plugin-sdk/payment-provider");
const { pagbankApi, PagBankApiError } = require("../lib/client");
const {
  PROVIDER,
  methodOf,
  normalizeCharge,
  paymentsOfOrder,
  paidCents,
  refundedCents,
  payerIdentity,
  paymentInstructions,
  candidateReferences,
} = require("../lib/payments");

const MAX_LOOKUPS = 10;

const ok = (payload) => ({ content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] });

const PAYMENT_ID = z
  .string()
  .trim()
  .regex(
    /^(ORDE|CHAR)_[A-Za-z0-9-]+$/i,
    "A PagBank id looks like CHAR_XXXXXXXX-… (charge) or ORDE_XXXXXXXX-… (order)",
  )
  .describe(
    "PagBank charge id (CHAR_…) or order id (ORDE_…). Get it from pagbank_find_payments, or from " +
      "the store order (e.g. WooCommerce transactionId).",
  );

const isNotFound = (err) => err instanceof PagBankApiError && [400, 404].includes(err.status);

const getCharge = (id) => pagbankApi("GET", `/charges/${encodeURIComponent(id)}`);
const getOrder = (id) => pagbankApi("GET", `/orders/${encodeURIComponent(id)}`);

/** The order a charge belongs to, or null when PagBank returns none. */
async function orderOfCharge(chargeId) {
  try {
    const res = await pagbankApi("GET", "/orders", { query: { charge_id: chargeId } });
    return (res?.orders || [])[0] || null;
  } catch (err) {
    if (isNotFound(err)) return null;
    throw err;
  }
}

/** Fetch something that may not exist (not every id on a store order is PagBank's). */
async function ifExists(promise) {
  try {
    return await promise;
  } catch (err) {
    if (isNotFound(err)) return null;
    throw err;
  }
}

/**
 * Which payment of an order a tool means.
 * - refund: the one charge with money left to refund
 * - resend: the one pending payment
 * - view:   a paid or refunded charge first, else a pending one, else the latest
 * More than one candidate for refund/resend is ambiguous: the agent must pass the charge id.
 */
function pickPayment(payments, purpose) {
  const by = (statuses) => payments.filter((p) => statuses.includes(p.status));
  const ambiguous = (list) =>
    toolError(
      "BAD_INPUT",
      `This PagBank order has ${list.length} payments that fit. Pass the charge id: ` +
        list.map((p) => `${p.paymentId} (${p.method}, ${p.status}, ${p.amount})`).join("; "),
      { details: { reason: "AMBIGUOUS_ORDER", paymentIds: list.map((p) => p.paymentId) } },
    );
  if (purpose === "refund") {
    const refundable = payments.filter((p) => p.refundableAmount > 0);
    if (refundable.length > 1) throw ambiguous(refundable);
    if (refundable.length === 1) return refundable[0];
  }
  if (purpose === "resend") {
    const pending = by(["pending"]);
    if (pending.length > 1) throw ambiguous(pending);
    if (pending.length === 1) return pending[0];
  }
  return (
    by(["paid", "partially_refunded", "refunded", "in_dispute"])[0] ||
    by(["pending", "authorized"])[0] ||
    [...payments].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))[0] ||
    null
  );
}

/**
 * Load one payment by charge or order id.
 * @returns {Promise<{ order: object|null, charge: object|null, payment: object, others: string[] }>}
 *   `charge` is null for an unpaid classic Pix order (its payment id is the order id).
 */
async function loadPayment(paymentId, purpose) {
  const id = paymentId.toUpperCase();
  if (id.startsWith("CHAR_")) {
    const charge = await getCharge(id);
    const order = await orderOfCharge(id);
    return { order, charge, payment: normalizeCharge(charge, order), others: [] };
  }
  const order = await getOrder(id);
  const payments = paymentsOfOrder(order);
  const payment = pickPayment(payments, purpose);
  if (!payment) {
    throw toolError("NOT_FOUND", `PagBank order ${id} has no payment yet.`, {
      details: { reason: "NO_PAYMENT", orderId: id },
    });
  }
  const charge = (order.charges || []).find((c) => String(c.id) === payment.paymentId) || null;
  const others = payments.map((p) => p.paymentId).filter((p) => p !== payment.paymentId);
  return { order, charge, payment, others };
}

/** Agent-facing note for a refund, by method. Never states a legal deadline. */
function refundNote(method) {
  if (method === "card") {
    return (
      "PagBank accepted the card refund. It shows on the customer's next card statements; when " +
      "exactly depends on their card issuer: do not promise a date."
    );
  }
  if (method === "pix") {
    return (
      "PagBank accepted the Pix refund and sends it back to the account that paid. PagBank does " +
      "not report when the payer's bank credits it: tell the customer the refund was issued, do " +
      "not say the money has arrived."
    );
  }
  if (method === "boleto") {
    return (
      "PagBank refunds a boleto payment to the payer's PagBank account balance (a payer without " +
      "an account gets an email from PagBank to create one). Tell the customer that; do not say " +
      "it went to their bank account."
    );
  }
  return "PagBank accepted the refund. Do not promise when the customer sees it.";
}

function registerPaymentTools(server) {
  server.registerTool(
    "pagbank_get_payment",
    {
      description:
        "Get one PagBank payment: status (pending, authorized, paid, partially_refunded, " +
        "refunded, cancelled, failed), method (pix, boleto, card), amount, refunded and " +
        "refundable amounts, Pix expiry or boleto due date, card brand and last digits, dates " +
        "and the store order reference. Pass a charge id (CHAR_…) or an order id (ORDE_…). " +
        "Does not return the Pix code or boleto line: use pagbank_resend_payment for that.",
      inputSchema: { payment_id: PAYMENT_ID },
    },
    async ({ payment_id }) => {
      try {
        const { payment, others } = await loadPayment(payment_id, "view");
        return ok(others.length ? { ...payment, otherPaymentIds: others } : payment);
      } catch (err) {
        return toolErrorResult(err);
      }
    },
  );

  server.registerTool(
    "pagbank_find_payments",
    {
      description:
        "Find the PagBank payments behind a store order. Pass the PagBank ids the order tool " +
        "shows (order id ORDE_… or charge id CHAR_…, often the order's transactionId). PagBank " +
        "cannot be searched by the store's own order number; pass it as order_id too and each " +
        "payment says whether its reference matches. found=false means PagBank has no payment " +
        "for those ids (another provider took the money, or it was never paid there).",
      inputSchema: {
        payment_ids: z
          .array(z.string())
          .max(MAX_LOOKUPS)
          .optional()
          .describe("PagBank order ids (ORDE_…) or charge ids (CHAR_…) from the order tool."),
        order_id: z
          .string()
          .optional()
          .describe(
            "The store order id or number (compared with the PagBank order reference), or a " +
              "PagBank order id.",
          ),
      },
    },
    async ({ payment_ids, order_id }) => {
      try {
        const { orderIds, chargeIds, unsearchable } = candidateReferences({
          paymentIds: payment_ids,
          orderId: order_id,
        });
        if (!orderIds.length && !chargeIds.length) {
          throw toolError(
            "BAD_INPUT",
            "PagBank can only be searched by its own ids. Pass the PagBank order id (ORDE_…) or " +
              "charge id (CHAR_…) from the store order (for WooCommerce, its transactionId). " +
              "Without it, hand off or ask the store team.",
            { details: { reason: "NO_PAGBANK_ID", given: unsearchable } },
          );
        }
        const found = new Map();
        const seenOrders = new Set();
        const addOrder = (order) => {
          if (!order || seenOrders.has(order.id)) return;
          seenOrders.add(order.id);
          for (const p of paymentsOfOrder(order)) found.set(p.paymentId, p);
        };
        for (const id of orderIds.slice(0, MAX_LOOKUPS)) addOrder(await ifExists(getOrder(id)));
        for (const id of chargeIds.slice(0, MAX_LOOKUPS)) {
          if (found.has(id)) continue;
          const order = await orderOfCharge(id);
          if (order) addOrder(order);
          if (!found.has(id)) {
            const charge = await ifExists(getCharge(id));
            if (charge) found.set(String(charge.id), normalizeCharge(charge, order));
          }
        }
        const storeRef = unsearchable[0] || null;
        const payments = [...found.values()]
          .map((p) =>
            storeRef
              ? { ...p, matchesStoreOrder: String(p.orderReference || "").includes(storeRef) }
              : p,
          )
          .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
        return ok({ found: payments.length > 0, payments });
      } catch (err) {
        return toolErrorResult(err);
      }
    },
  );

  server.registerTool(
    "pagbank_resend_payment",
    {
      description:
        "Get the Pix copy-paste code (and QR image link) or the boleto line (and PDF link) of an " +
        "UNPAID PagBank payment so the customer can pay. Requires the email or phone the " +
        "customer gave you, which must match the customer on the PagBank order; nothing is " +
        "returned otherwise. Send the code or link as returned. found=false means there is " +
        "nothing valid to send (paid, cancelled, expired Pix or overdue boleto): send the " +
        "store's payment link with its own tool, or hand off.",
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
        const { order, charge, payment: p } = await loadPayment(args.payment_id, "resend");
        const onPayment = payerIdentity(order, charge);
        if (!onPayment.emails.length && !onPayment.phones.length) {
          throw toolError(
            "PRECONDITION",
            "PagBank has no customer email or phone on this payment, so the code cannot be " +
              "shared from here. Use the store's own resend tool (it checks the order) or hand off.",
            { details: { reason: "NO_PAYER_IDENTITY" } },
          );
        }
        const matchedBy = matchIdentity(onPayment, args);
        if (!matchedBy) {
          throw toolError(
            "PRECONDITION",
            "The email/phone given does not match the customer on this payment. Do not share " +
              "payment details; ask the customer to confirm the email used to pay.",
            { details: { reason: "IDENTITY_MISMATCH" } },
          );
        }
        const base = {
          paymentId: p.paymentId,
          matchedBy,
          status: p.status,
          method: p.method,
          amount: p.amount,
          currency: p.currency,
        };
        if (p.status !== "pending") {
          let message = `This payment is ${p.status}; it can no longer be paid.`;
          if (["paid", "partially_refunded", "authorized"].includes(p.status)) {
            message = "This payment is already paid.";
          } else if (p.method === "pix" && p.status === "cancelled" && p.expiresAt) {
            message =
              "The Pix code expired. Send the store's payment link with its own tool (it lets " +
              "the customer generate a new code), or hand off.";
          }
          return ok({ ...base, found: false, expiresAt: p.expiresAt, message });
        }
        if (p.method === "boleto" && p.dueDate && p.dueDate < new Date().toISOString().slice(0, 10)) {
          return ok({
            ...base,
            found: false,
            dueDate: p.dueDate,
            message:
              "The boleto is past its due date. Send the store's payment link with its own tool, " +
              "or hand off.",
          });
        }
        if (charge && String(charge.status).toUpperCase() === "IN_ANALYSIS") {
          return ok({
            ...base,
            found: false,
            message: "PagBank is still analysing this payment; there is nothing to pay again.",
          });
        }
        const instructions = paymentInstructions(order, charge);
        if (!instructions.pixCopyPaste && !instructions.boletoLine) {
          return ok({
            ...base,
            found: false,
            message: "PagBank returned no Pix code or boleto line for this payment. Hand off.",
          });
        }
        return ok({
          ...base,
          found: true,
          ...(p.method === "boleto"
            ? { boletoLine: instructions.boletoLine, boletoUrl: instructions.boletoUrl, dueDate: p.dueDate }
            : {
                pixCopyPaste: instructions.pixCopyPaste,
                qrImageUrl: instructions.qrImageUrl,
                expiresAt: p.expiresAt,
              }),
        });
      } catch (err) {
        return toolErrorResult(err);
      }
    },
  );

  server.registerTool(
    "pagbank_refund",
    {
      description:
        "Refund a paid PagBank charge, in full (no amount) or in part. Never more than what is " +
        "still refundable; a repeated call does not refund twice. Pass the charge id (CHAR_…) " +
        "or an order id with a single paid charge. A PROVIDER_DOWN error (refunds temporarily " +
        "unavailable at PagBank) means nothing was refunded: try again later. On an " +
        "OUTCOME_UNKNOWN error, call pagbank_refund_status before retrying.",
      inputSchema: {
        payment_id: PAYMENT_ID,
        amount: z
          .number()
          .positive()
          .optional()
          .describe("Amount to refund in the payment currency. Omit for the full remaining amount."),
        currency: z
          .string()
          .regex(/^[A-Za-z]{3}$/)
          .describe(
            'The payment\'s currency code ("BRL"), as pagbank_get_payment shows it. The person ' +
              "approving the refund sees the amount in it; a different currency is refused.",
          ),
      },
    },
    async ({ payment_id, amount, currency }) => {
      try {
        const { charge, payment: p } = await loadPayment(payment_id, "refund");
        if (currency.toUpperCase() !== String(p.currency).toUpperCase()) {
          throw toolError(
            "BAD_INPUT",
            `This payment is in ${p.currency}, not ${currency}. Pass currency "${p.currency}".`,
            { details: { reason: "CURRENCY_MISMATCH", currency: p.currency } },
          );
        }
        if (p.status === "refunded") {
          throw toolError("PRECONDITION", "This payment has already been fully refunded.", {
            details: { reason: "ALREADY_REFUNDED" },
          });
        }
        if (!charge || String(charge.status).toUpperCase() !== "PAID") {
          throw toolError(
            "PRECONDITION",
            p.status === "authorized"
              ? "This card payment is only authorised, not captured; cancelling it is for the " +
                  "store team. Hand off."
              : `This payment is ${p.status}, so there is no money to refund. Hand off if the ` +
                  "customer was charged.",
            { details: { reason: "NOT_PAID", providerStatus: charge?.status || p.providerStatus } },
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
        const idempotencyKey = refundIdempotencyKey({
          provider: PROVIDER,
          paymentId: p.paymentId,
          amountCents: bound.amountCents,
          refundedCentsBefore: refundedBefore,
        });
        const updated = await pagbankApi(
          "POST",
          `/charges/${encodeURIComponent(p.paymentId)}/cancel`,
          {
            body: { amount: { value: bound.amountCents } },
            headers: { "x-idempotency-key": idempotencyKey },
          },
        );
        const after = updated?.amount?.summary ? normalizeCharge(updated) : null;
        return ok({
          paymentId: p.paymentId,
          method: p.method,
          refund: {
            refundId: null,
            status: "succeeded",
            providerStatus: updated?.status || null,
            amount: fromCents(bound.amountCents),
            createdAt: null,
          },
          currency: p.currency,
          paymentStatus: after ? after.status : null,
          refundedTotal: after ? after.refundedAmount : fromCents(refundedBefore + bound.amountCents),
          refundableAfter: fromCents(bound.remainingCents - bound.amountCents),
          note: refundNote(methodOf(charge)),
        });
      } catch (err) {
        return toolErrorResult(err);
      }
    },
  );

  server.registerTool(
    "pagbank_refund_status",
    {
      description:
        "Check the refunds of a PagBank payment: the total refunded so far, what is still " +
        "refundable, and a note on what to tell the customer. PagBank reports one refunded " +
        "total per charge, not each partial refund.",
      inputSchema: { payment_id: PAYMENT_ID },
    },
    async ({ payment_id }) => {
      try {
        const { payment: p } = await loadPayment(payment_id, "view");
        return ok({
          paymentId: p.paymentId,
          paymentStatus: p.status,
          method: p.method,
          currency: p.currency,
          refundedAmount: p.refundedAmount,
          refundableAmount: p.refundableAmount,
          refunds: p.refunds.map((r) => ({ ...r, note: refundNote(p.method) })),
          message: p.refunds.length ? undefined : "This payment has no refunds.",
        });
      } catch (err) {
        return toolErrorResult(err);
      }
    },
  );
}

module.exports = { registerPaymentTools, refundNote, pickPayment };
