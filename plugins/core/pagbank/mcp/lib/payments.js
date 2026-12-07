/**
 * PagBank order/charge → payment_provider contract shapes, plus the mapping
 * from store order references to PagBank ids.
 *
 * Contract: @hay/plugin-sdk/payment-provider (README.md there).
 *
 * PagBank model (Orders API v4):
 * - An order (ORDE_…) holds the customer, the store's `reference_id` and its
 *   charges (CHAR_…). Amounts are integer cents.
 * - A card, boleto or "v2" Pix payment is a charge from the start (status
 *   WAITING until paid; a Pix charge carries `qr_code.text`).
 * - A "classic" Pix order holds `qr_codes[]` and no charge until the shopper
 *   pays; then a PIX charge appears. Such an unpaid order is reported as one
 *   pending Pix payment whose paymentId is the order id.
 * - Refunds are partial or full cancels of a charge. PagBank keeps no refund
 *   list: only `amount.summary.refunded`; the charge stays PAID until all of it
 *   is refunded, then turns CANCELED.
 *
 * @see https://developer.pagbank.com.br/reference/objeto-order
 * @see https://developer.pagbank.com.br/reference/criar-pedido-com-qr-code-pix-v2
 * @see https://developer.pagbank.com.br/reference/criar-pagar-pedido-com-boleto
 * @see https://developer.pagbank.com.br/docs/servicos-de-pedidos-e-pagamentos (Cancelamento de pagamentos)
 */

const { fromCents } = require("@hay/plugin-sdk/payment-provider");

const PROVIDER = "pagbank";

/** PagBank charge status → contract PAYMENT_STATUSES (before the refund adjustment). */
const CHARGE_STATUS = {
  WAITING: "pending",
  IN_ANALYSIS: "pending",
  AUTHORIZED: "authorized",
  PAID: "paid",
  DECLINED: "failed",
  CANCELED: "cancelled",
};

const ID_IN_TEXT = /\b(?:ORDE|CHAR)_[A-Za-z0-9-]{8,}/gi;

const cents = (v) => (Number.isFinite(Number(v)) && v !== null && v !== "" ? Math.round(Number(v)) : null);
const str = (v) => (typeof v === "string" && v.trim() ? v.trim() : null);

function methodOf(charge) {
  const type = String(charge?.payment_method?.type || "").toUpperCase();
  if (type === "PIX") return "pix";
  if (type === "CREDIT_CARD" || type === "DEBIT_CARD") return "card";
  if (type === "BOLETO") return "boleto";
  return "other";
}

/** The order's QR codes; the docs show both `qr_codes` and `qr_code` as the array name. */
function orderQrCodes(order) {
  const list = Array.isArray(order?.qr_codes) ? order.qr_codes : order?.qr_code;
  return Array.isArray(list) ? list.filter((q) => q && typeof q === "object") : [];
}

const isPast = (date, now) => {
  const t = Date.parse(date || "");
  return Number.isFinite(t) && t <= now;
};

/** Paid cents: PagBank's summary, or the charge value when it says PAID without one. */
function paidCents(charge) {
  const summary = charge?.amount?.summary || {};
  const paid = cents(summary.paid);
  if (paid !== null) return paid;
  return String(charge?.status).toUpperCase() === "PAID" ? cents(charge?.amount?.value) || 0 : 0;
}

/** Cents refunded (or being refunded) on a charge. */
const refundedCents = (charge) => cents(charge?.amount?.summary?.refunded) || 0;

/** Pix expiry of a charge ("v2" Pix), else of the order's QR code. */
function pixExpiry(charge, order) {
  return (
    str(charge?.payment_method?.pix?.expiration_date) ||
    str(orderQrCodes(order).find((q) => str(q.expiration_date))?.expiration_date)
  );
}

/**
 * PagBank keeps only the refunded total on a charge, so the refunds are one
 * entry with that total. It is `succeeded`: PagBank accepted and recorded it
 * (a refund PagBank cannot make fails the cancel call itself). PagBank's API
 * does not say when the money reaches the payer.
 */
function refundsOf(charge) {
  const refunded = refundedCents(charge);
  if (!refunded) return [];
  return [
    {
      refundId: null,
      status: "succeeded",
      providerStatus: charge.status || null,
      amount: fromCents(refunded),
      createdAt: null,
    },
  ];
}

/**
 * One PagBank charge in the contract's normalised shape (never carries the
 * Pix code or boleto line).
 *
 * @param {object} charge
 * @param {object | null} [order] - the charge's order, for the store reference
 * @param {number} [now]
 */
function normalizeCharge(charge, order = null, now = Date.now()) {
  const method = methodOf(charge);
  const totalCents = cents(charge?.amount?.summary?.total) ?? cents(charge?.amount?.value) ?? 0;
  const paid = paidCents(charge);
  const refunded = refundedCents(charge);
  const providerStatus = String(charge?.status || "").toUpperCase();
  let status = CHARGE_STATUS[providerStatus] || "pending";
  if (status === "cancelled" && (paid > 0 || refunded > 0)) status = "refunded";
  if (status === "paid" && refunded > 0) {
    status = refunded >= paid ? "refunded" : "partially_refunded";
  }
  const expiresAt = method === "pix" ? pixExpiry(charge, order) : null;
  if (status === "pending" && method === "pix" && isPast(expiresAt, now)) status = "cancelled";
  const refundable = status === "paid" || status === "partially_refunded";
  const card = charge?.payment_method?.card;
  return {
    provider: PROVIDER,
    paymentId: String(charge.id),
    orderId: str(order?.id) || str(charge?.metadata?.ps_order_id),
    orderReference: str(order?.reference_id) || str(charge?.reference_id),
    status,
    providerStatus: charge?.status || null,
    providerStatusDetail: str(charge?.payment_response?.message),
    method,
    amount: fromCents(totalCents),
    currency: charge?.amount?.currency || "BRL",
    refundedAmount: fromCents(refunded),
    refundableAmount: refundable ? fromCents(Math.max(0, paid - refunded)) : 0,
    createdAt: charge?.created_at || null,
    paidAt: charge?.paid_at || null,
    expiresAt,
    dueDate: method === "boleto" ? str(charge?.payment_method?.boleto?.due_date) : null,
    card:
      method === "card" && card
        ? {
            brand: card.brand || null,
            lastDigits: card.last_digits || null,
            installments: charge.payment_method.installments || null,
          }
        : null,
    refunds: refundsOf(charge),
  };
}

/**
 * An unpaid "classic" Pix order (QR codes, no charge yet) as one pending Pix
 * payment whose paymentId is the order id. Expired → cancelled.
 */
function normalizePendingPixOrder(order, now = Date.now()) {
  const qr = orderQrCodes(order)[0] || {};
  const expiresAt = str(qr.expiration_date);
  return {
    provider: PROVIDER,
    paymentId: String(order.id),
    orderId: String(order.id),
    orderReference: str(order.reference_id),
    status: isPast(expiresAt, now) ? "cancelled" : "pending",
    providerStatus: "WAITING",
    providerStatusDetail: null,
    method: "pix",
    amount: fromCents(cents(qr.amount?.value) || 0),
    currency: "BRL",
    refundedAmount: 0,
    refundableAmount: 0,
    createdAt: order.created_at || null,
    paidAt: null,
    expiresAt,
    dueDate: null,
    card: null,
    refunds: [],
  };
}

/** True when the order is an unpaid "classic" Pix order: QR codes and no Pix charge. */
const hasPendingPixQr = (order) =>
  orderQrCodes(order).length > 0 &&
  !(order.charges || []).some((c) => methodOf(c) === "pix");

/** Every payment of an order: its charges, plus a pending classic Pix QR. */
function paymentsOfOrder(order, now = Date.now()) {
  const payments = (order?.charges || []).map((c) => normalizeCharge(c, order, now));
  if (hasPendingPixQr(order)) payments.push(normalizePendingPixOrder(order, now));
  return payments;
}

/** Emails and phones PagBank holds for the payer (for the identity gate). */
function payerIdentity(order, charge) {
  const customer = order?.customer || {};
  const phoneList = [customer.phones, customer.phone].find(Array.isArray) || [];
  const phones = phoneList
    .map((p) => (p && (p.number || p.area) ? `${p.area || ""}${p.number || ""}` : null))
    .filter(Boolean);
  return {
    emails: [customer.email, charge?.payment_method?.boleto?.holder?.email].filter(Boolean),
    phones,
  };
}

const httpsLink = (href) => (typeof href === "string" && /^https:\/\//i.test(href) ? href : null);

function linkWhere(links, test) {
  return httpsLink((Array.isArray(links) ? links : []).find((l) => l && test(l))?.href);
}

/**
 * What can be sent to the shopper to pay: the Pix copy-paste code (+ QR image
 * link) or the boleto line (+ PDF link). `charge` is null for a classic Pix order.
 */
function paymentInstructions(order, charge) {
  if (!charge || methodOf(charge) === "pix") {
    const qr = orderQrCodes(order).find((q) => str(q.text));
    const pixCopyPaste = str(charge?.qr_code?.text) || str(qr?.text);
    const isPng = (l) => String(l.rel || "").toUpperCase() === "QRCODE.PNG";
    const qrImageUrl = linkWhere(charge?.links, isPng) || linkWhere(qr?.links, isPng);
    return { pixCopyPaste, qrImageUrl, boletoLine: null, boletoUrl: null };
  }
  if (methodOf(charge) === "boleto") {
    const boleto = charge.payment_method?.boleto || {};
    return {
      pixCopyPaste: null,
      qrImageUrl: null,
      boletoLine: str(boleto.formatted_barcode) || str(boleto.barcode),
      boletoUrl: linkWhere(charge.links, (l) => String(l.media || "").toLowerCase() === "application/pdf"),
    };
  }
  return { pixCopyPaste: null, qrImageUrl: null, boletoLine: null, boletoUrl: null };
}

/**
 * Turn store order references into PagBank lookups. PagBank can only be
 * queried by its own ids: an order id (ORDE_…) or a charge id (CHAR_…). Store
 * plugins usually keep one of them as the order's transaction id. Anything
 * else (the store's order number) cannot be searched in PagBank's API.
 *
 * @returns {{ orderIds: string[], chargeIds: string[], unsearchable: string[] }}
 */
function candidateReferences({ paymentIds = [], orderId } = {}) {
  const orderIds = new Set();
  const chargeIds = new Set();
  const unsearchable = new Set();
  for (const raw of [...paymentIds, orderId]) {
    const value = String(raw ?? "").trim();
    if (!value) continue;
    const ids = value.match(ID_IN_TEXT) || [];
    if (!ids.length) {
      unsearchable.add(value.replace(/^#/, ""));
      continue;
    }
    for (const id of ids) {
      const upper = id.toUpperCase();
      (upper.startsWith("ORDE_") ? orderIds : chargeIds).add(upper);
    }
  }
  return { orderIds: [...orderIds], chargeIds: [...chargeIds], unsearchable: [...unsearchable] };
}

module.exports = {
  PROVIDER,
  methodOf,
  normalizeCharge,
  normalizePendingPixOrder,
  hasPendingPixQr,
  paymentsOfOrder,
  paidCents,
  refundedCents,
  payerIdentity,
  paymentInstructions,
  candidateReferences,
};
