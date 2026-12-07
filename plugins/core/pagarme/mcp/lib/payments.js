/**
 * Pagar.me charge → payment_provider contract shapes, plus the mapping from
 * store order references to Pagar.me charges.
 *
 * Contract: @hay/plugin-sdk/payment-provider (README.md there).
 *
 * In Pagar.me API v5 the payment is the *charge* (`ch_…`); an *order* (`or_…`)
 * holds one or more charges. Amounts are integer cents.
 *
 * Statuses, from the docs:
 * - charge `status`: pending, paid, canceled, processing, failed, overpaid,
 *   underpaid (https://docs.pagar.me/reference/listar-cobranças) and
 *   chargedback (https://docs.pagar.me/page/chargeback-novo-status-na-cobrança).
 * - `last_transaction.status`: Pix waiting_payment, paid, pending_refund,
 *   refunded, with_error, failed (https://docs.pagar.me/reference/pix-2);
 *   boleto generated, viewed, underpaid, overpaid, paid, voided, with_error,
 *   failed, processing (https://docs.pagar.me/reference/boleto-1); card
 *   authorized_pending_capture, not_authorized, captured, partial_capture,
 *   waiting_capture, refunded, voided, partial_refunded, partial_void,
 *   error_on_voiding, error_on_refunding, waiting_cancellation, with_error,
 *   failed, chargedback (https://docs.pagar.me/docs/cobrança).
 *
 * Refunds: Pagar.me has no refund list on a charge. A refund is a cancel of
 * the charge (DELETE /charges/{id}); the charge then carries `canceled_amount`
 * / `canceled_at` and its last transaction moves to refunded (card) or
 * pending_refund → refunded (Pix, boleto). So a charge reports at most one
 * refund entry: the total refunded so far, with the state of the latest one.
 */

const { fromCents } = require("@hay/plugin-sdk/payment-provider");

const PROVIDER = "pagarme";

/** Transaction statuses that describe a refund (or its failure) → contract REFUND_STATUSES. */
const REFUND_TX_STATUS = {
  refunded: "succeeded",
  partial_refunded: "succeeded",
  voided: "succeeded",
  partial_void: "succeeded",
  pending_refund: "pending",
  waiting_cancellation: "pending",
  error_on_refunding: "failed",
  error_on_voiding: "failed",
};

const PAID_CHARGE = new Set(["paid", "overpaid", "underpaid"]);
const AUTHORIZED_TX = new Set(["authorized_pending_capture", "waiting_capture"]);
const CARD_METHODS = new Set(["credit_card", "debit_card", "voucher", "private_label"]);

const lower = (v) => String(v || "").toLowerCase();
const cents = (v) => (Number.isInteger(v) && v > 0 ? v : 0);

function methodOf(charge) {
  const m = lower(charge.payment_method);
  if (m === "pix") return "pix";
  if (m === "boleto") return "boleto";
  if (CARD_METHODS.has(m)) return "card";
  return "other";
}

/** Cents the customer actually paid on this charge. */
function paidCents(charge) {
  const paid = cents(charge.paid_amount);
  if (paid) return paid;
  return PAID_CHARGE.has(lower(charge.status)) ? cents(charge.amount) : 0;
}

/** The last transaction's refund state ("succeeded" | "pending" | "failed"), or null. */
function refundTxStatus(charge) {
  return REFUND_TX_STATUS[lower(charge.last_transaction?.status)] || null;
}

/**
 * Cents already refunded or being refunded. `canceled_amount` is authoritative;
 * without it a refund-state transaction counts its own amount (or the whole
 * paid amount), which over- rather than under-counts, so a refund bound built
 * on it never lets more money out than was paid.
 */
function refundedCents(charge) {
  const paid = paidCents(charge);
  if (!paid) return 0;
  const canceled = cents(charge.canceled_amount);
  if (canceled) return Math.min(canceled, paid);
  const txState = refundTxStatus(charge);
  if (txState === "succeeded" || txState === "pending") {
    const txAmount = cents(charge.last_transaction?.amount);
    return txAmount && txAmount < paid ? txAmount : paid;
  }
  // A cancelled charge that had been paid was refunded in full.
  if (lower(charge.status) === "canceled") return paid;
  return 0;
}

/** The charge's refunds in the contract shape (see the module comment: at most one entry). */
function refundsOf(charge) {
  const refunded = refundedCents(charge);
  const tx = charge.last_transaction || {};
  const txState = refundTxStatus(charge);
  if (!refunded && txState !== "failed") return [];
  return [
    {
      refundId: txState && tx.id ? String(tx.id) : null,
      status: txState || "succeeded",
      providerStatus: tx.status || charge.status || null,
      amount: fromCents(refunded),
      createdAt:
        charge.canceled_at || (txState ? tx.updated_at : null) || charge.updated_at || null,
    },
  ];
}

function baseStatus(charge, paid) {
  const status = lower(charge.status);
  if (status === "chargedback") return "in_dispute";
  if (paid > 0 && (PAID_CHARGE.has(status) || status === "canceled" || refundTxStatus(charge))) {
    return "paid";
  }
  if (status === "canceled") return "cancelled";
  if (status === "failed") return "failed";
  if (AUTHORIZED_TX.has(lower(charge.last_transaction?.status))) return "authorized";
  return "pending";
}

/** A Pagar.me charge in the contract's normalised shape (never carries the Pix code or boleto line). */
function normalizePayment(charge) {
  const paid = paidCents(charge);
  const refunded = refundedCents(charge);
  let status = baseStatus(charge, paid);
  if (status === "paid" && refunded > 0) {
    status = refunded >= paid ? "refunded" : "partially_refunded";
  }
  const refundable = status === "paid" || status === "partially_refunded";
  const tx = charge.last_transaction || {};
  const method = methodOf(charge);
  return {
    provider: PROVIDER,
    paymentId: String(charge.id),
    orderId: charge.order?.id || null,
    orderReference: charge.order?.code || charge.code || null,
    customerId: charge.customer?.id || null,
    status,
    providerStatus: charge.status || null,
    providerStatusDetail: tx.status || null,
    method,
    amount: fromCents(cents(charge.amount)),
    paidAmount: fromCents(paid),
    currency: charge.currency || null,
    refundedAmount: fromCents(refunded),
    refundableAmount: refundable ? fromCents(Math.max(0, paid - refunded)) : 0,
    createdAt: charge.created_at || null,
    paidAt: charge.paid_at || null,
    // Pix: when the QR code stops working. Boleto: the due date.
    expiresAt: method === "pix" ? tx.expires_at || null : null,
    dueAt: method === "boleto" ? tx.due_at || null : null,
    card:
      method === "card" && tx.card
        ? {
            brand: tx.card.brand || null,
            lastFour: tx.card.last_four_digits || null,
            installments: tx.installments ?? null,
          }
        : null,
    // Why a card was declined, in the acquirer's words (only on failed payments).
    declineReason: status === "failed" ? tx.acquirer_message || null : null,
    refunds: refundsOf(charge),
  };
}

function phoneOf(p) {
  if (!p || !(p.number || p.area_code)) return null;
  return `${p.country_code || ""}${p.area_code || ""}${p.number || ""}`;
}

/** Emails and phones on a Pagar.me customer record (for identity checks). */
function contactOf(customer) {
  const phones = customer?.phones || {};
  return {
    emails: [customer?.email].filter(Boolean),
    phones: [phoneOf(phones.mobile_phone), phoneOf(phones.home_phone)].filter(Boolean),
  };
}

/** Emails and phones Pagar.me holds for the charge's customer (for the identity gate). */
const payerIdentity = (charge) => contactOf(charge.customer);

const httpsOrNull = (link) =>
  typeof link === "string" && /^https:\/\//i.test(link.trim()) ? link.trim() : null;
const textOrNull = (v) => (typeof v === "string" && v.trim() ? v.trim() : null);

/**
 * What can be sent to the shopper to pay: the Pix copy-paste code (+ the QR
 * image link) or the boleto's digitable line (+ its page or PDF).
 */
function paymentInstructions(charge) {
  const tx = charge.last_transaction || {};
  const method = methodOf(charge);
  if (method === "pix") {
    return {
      pixCopyPaste: textOrNull(tx.qr_code),
      boletoLine: null,
      paymentUrl: httpsOrNull(tx.qr_code_url),
      expiresAt: tx.expires_at || null,
    };
  }
  if (method === "boleto") {
    return {
      pixCopyPaste: null,
      boletoLine: textOrNull(tx.line),
      paymentUrl: httpsOrNull(tx.url) || httpsOrNull(tx.pdf),
      expiresAt: tx.due_at || null,
    };
  }
  return { pixCopyPaste: null, boletoLine: null, paymentUrl: null, expiresAt: null };
}

/**
 * Turn store order references into lookups.
 *
 * - `paymentIds`: anything an order tool exposed. Pagar.me charge ids (`ch_…`)
 *   are fetched directly, order ids (`or_…`) through their order; anything
 *   else is searched as the order / charge `code` (the reference the store
 *   sent to Pagar.me).
 * - `orderId`: the store order id or number, searched the same way.
 *
 * @returns {{ chargeIds: string[], orderIds: string[], codes: string[] }}
 */
function candidateReferences({ paymentIds = [], orderId } = {}) {
  const chargeIds = new Set();
  const orderIds = new Set();
  const codes = new Set();
  const add = (raw) => {
    const value = String(raw ?? "")
      .trim()
      .replace(/^#/, "");
    if (!value) return;
    if (/^ch_[A-Za-z0-9]+$/.test(value)) chargeIds.add(value);
    else if (/^or_[A-Za-z0-9]+$/.test(value)) orderIds.add(value);
    else codes.add(value);
  };
  for (const raw of paymentIds) {
    for (const part of String(raw ?? "").split(/[\s,;|]+/)) add(part);
  }
  add(orderId);
  return { chargeIds: [...chargeIds], orderIds: [...orderIds], codes: [...codes] };
}

module.exports = {
  PROVIDER,
  normalizePayment,
  refundedCents,
  refundsOf,
  paidCents,
  contactOf,
  payerIdentity,
  paymentInstructions,
  candidateReferences,
};
