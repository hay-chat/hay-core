/**
 * PayPal captures, orders, refunds and transactions → payment_provider
 * contract shapes. Contract: @hay/plugin-sdk/payment-provider (README.md there).
 *
 * The contract's `paymentId` is the PayPal capture id (the transaction id the
 * buyer sees on their receipt, and what a refund targets). An order that was
 * never captured is reported under its order id with status pending,
 * authorized or cancelled.
 *
 * @see https://developer.paypal.com/docs/api/payments/v2/  (captures, refunds)
 * @see https://developer.paypal.com/docs/api/orders/v2/    (orders, payments.captures/refunds)
 * @see https://developer.paypal.com/docs/api/transaction-search/v1/
 */

const { toCents, fromCents } = require("@hay/plugin-sdk/payment-provider");

const PROVIDER = "paypal";

/** Capture status (payments v2 capture_status.status) → contract status, before refund/dispute adjustments. */
const CAPTURE_STATUS = {
  COMPLETED: "paid",
  PARTIALLY_REFUNDED: "partially_refunded",
  REFUNDED: "refunded",
  PENDING: "pending",
  DECLINED: "failed",
  FAILED: "failed",
};

/** capture_status_details.reason values that mean the money is held by a complaint or chargeback. */
const DISPUTE_REASONS = new Set(["BUYER_COMPLAINT", "CHARGEBACK"]);

/** Refund status (refund_status.status) → contract REFUND_STATUSES. */
const REFUND_STATUS = {
  COMPLETED: "succeeded",
  PENDING: "pending",
  FAILED: "failed",
  CANCELLED: "failed",
};

/** Transaction search transaction_status: D denied, P pending, S success, V reversed. */
const TRANSACTION_STATUS = { S: "paid", P: "pending", D: "failed", V: "refunded" };

const upper = (v) => String(v || "").toUpperCase();

function money(amount) {
  return {
    cents: toCents(amount?.value) || 0,
    currency: amount?.currency_code ? upper(amount.currency_code) : null,
  };
}

/** card | other (PayPal wallet, Venmo, Pay Later, bank) from an order's payment_source. */
function methodOf(order) {
  const source = order?.payment_source || {};
  if (source.card || source.apple_pay || source.google_pay) return "card";
  return "other";
}

/** Emails and phones PayPal holds for the payer of an order (for the identity gate). */
function payerIdentity(order) {
  const wallet = order?.payment_source?.paypal || order?.payment_source?.venmo || {};
  return {
    emails: [order?.payer?.email_address, wallet.email_address].filter(Boolean),
    phones: [
      order?.payer?.phone?.phone_number?.national_number,
      wallet.phone_number?.national_number,
    ].filter(Boolean),
  };
}

function normalizeRefund(r) {
  const { cents, currency } = money(r.amount);
  return {
    refundId: r.id ? String(r.id) : null,
    status: REFUND_STATUS[upper(r.status)] || "pending",
    providerStatus: r.status || null,
    providerStatusDetail: r.status_details?.reason || null,
    amount: fromCents(cents),
    amountCents: cents,
    currency,
    createdAt: r.create_time || null,
  };
}

/** Purchase unit of an order that holds this capture, or null. */
function unitOfCapture(order, captureId) {
  return (
    (order?.purchase_units || []).find((u) =>
      (u.payments?.captures || []).some((c) => c.id === captureId),
    ) || null
  );
}

/**
 * The refunds on an order that belong to one capture. A refund names its
 * capture in its `up` link; when no refund carries one, a purchase unit with a
 * single capture owns all of its refunds.
 *
 * @returns {object[] | null} null when the order cannot tell (no order).
 */
function refundsOfCapture(order, captureId) {
  if (!order) return null;
  const unit = unitOfCapture(order, captureId);
  if (!unit) return null;
  const refunds = unit.payments?.refunds || [];
  const linked = refunds.filter((r) =>
    (r.links || []).some((l) => l.rel === "up" && String(l.href || "").endsWith(`/captures/${captureId}`)),
  );
  if (linked.length || refunds.some((r) => (r.links || []).some((l) => l.rel === "up"))) return linked;
  return (unit.payments?.captures || []).length === 1 ? refunds : null;
}

function liveRefundedCents(refunds) {
  return refunds.filter((r) => r.status !== "failed").reduce((sum, r) => sum + r.amountCents, 0);
}

/**
 * A capture in the contract shape.
 *
 * @param {object} capture  GET /v2/payments/captures/{id}
 * @param {{ order?: object | null, openDispute?: boolean }} [context]
 *   order: GET /v2/checkout/orders/{supplementary_data.related_ids.order_id}
 *   (method, payer and the capture's refunds come from it).
 */
function normalizeCapture(capture, { order = null, openDispute = false } = {}) {
  const { cents: paidCents, currency } = money(capture.amount);
  const rawRefunds = refundsOfCapture(order, capture.id);
  const refunds = (rawRefunds || []).map(normalizeRefund);
  const providerStatus = upper(capture.status);
  const reason = capture.status_details?.reason || null;

  let refundedCents = liveRefundedCents(refunds);
  // REFUNDED with no refund list (no order to read it from) still means all of it.
  if (providerStatus === "REFUNDED") refundedCents = Math.max(refundedCents, paidCents);
  // PARTIALLY_REFUNDED without the list: PayPal says some went back, not how much.
  const refundsKnown = !(providerStatus === "PARTIALLY_REFUNDED" && rawRefunds === null);

  let status = CAPTURE_STATUS[providerStatus] || "pending";
  if (providerStatus === "PENDING" && DISPUTE_REASONS.has(reason)) status = "in_dispute";
  if ((status === "paid" || status === "partially_refunded") && refundsKnown) {
    if (refundedCents >= paidCents && paidCents > 0) status = "refunded";
    else if (refundedCents > 0) status = "partially_refunded";
  }
  if (openDispute && status !== "refunded") status = "in_dispute";

  const refundable = (status === "paid" || status === "partially_refunded") && refundsKnown;
  const unit = order ? unitOfCapture(order, capture.id) : null;
  return {
    provider: PROVIDER,
    paymentId: String(capture.id),
    paypalOrderId: capture.supplementary_data?.related_ids?.order_id || order?.id || null,
    orderReference:
      capture.invoice_id || capture.custom_id || unit?.invoice_id || unit?.custom_id || null,
    status,
    providerStatus: capture.status || null,
    providerStatusDetail: reason,
    method: methodOf(order),
    amount: fromCents(paidCents),
    currency,
    refundedAmount: fromCents(Math.min(refundedCents, paidCents)),
    refundableAmount: refundable ? fromCents(Math.max(0, paidCents - refundedCents)) : 0,
    refundsKnown,
    createdAt: capture.create_time || null,
    paidAt: providerStatus === "PENDING" || status === "failed" ? null : capture.create_time || null,
    refunds: refunds.map(({ amountCents, ...r }) => r),
  };
}

/**
 * An order with no capture (never paid, only authorised, or voided) in the
 * contract shape, under the order id.
 */
function normalizeUncapturedOrder(order) {
  const unit = (order.purchase_units || [])[0] || {};
  const { cents, currency } = money(unit.amount);
  const authorized = (order.purchase_units || []).some((u) =>
    (u.payments?.authorizations || []).some((a) => ["CREATED", "PENDING"].includes(upper(a.status))),
  );
  const providerStatus = upper(order.status);
  let status = "pending";
  if (providerStatus === "VOIDED") status = "cancelled";
  else if (authorized) status = "authorized";
  return {
    provider: PROVIDER,
    paymentId: String(order.id),
    paypalOrderId: String(order.id),
    orderReference: unit.invoice_id || unit.custom_id || null,
    status,
    providerStatus: order.status || null,
    providerStatusDetail: null,
    method: methodOf(order),
    amount: fromCents(cents),
    currency,
    refundedAmount: 0,
    refundableAmount: 0,
    refundsKnown: true,
    createdAt: order.create_time || null,
    paidAt: null,
    refunds: [],
  };
}

/** All capture ids on an order, newest first as PayPal lists them per unit. */
function captureIdsOf(order) {
  return (order?.purchase_units || []).flatMap((u) => (u.payments?.captures || []).map((c) => c.id));
}

/**
 * A Transaction Search row (an older or non-Orders-v2 payment the capture API
 * does not return) in the contract shape. Lookup only: it cannot be refunded
 * from here.
 */
function normalizeTransaction(detail) {
  const info = detail.transaction_info || {};
  const { cents, currency } = money(info.transaction_amount);
  return {
    provider: PROVIDER,
    paymentId: String(info.transaction_id),
    paypalOrderId: null,
    orderReference: info.invoice_id || info.custom_field || null,
    status: TRANSACTION_STATUS[upper(info.transaction_status)] || "pending",
    providerStatus: info.transaction_status || null,
    providerStatusDetail: info.transaction_event_code || null,
    method: "other",
    amount: fromCents(Math.abs(cents)),
    currency,
    refundedAmount: upper(info.transaction_status) === "V" ? fromCents(Math.abs(cents)) : 0,
    refundableAmount: 0,
    refundsKnown: false,
    createdAt: info.transaction_initiation_date || null,
    paidAt: upper(info.transaction_status) === "S" ? info.transaction_initiation_date || null : null,
    refunds: [],
  };
}

const alnum = (s) =>
  String(s ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");

/**
 * Does a store order number match an invoice id / custom field PayPal holds?
 * Exact, or the store's prefix in front of it ("WC-1042", "#1042" for "1042").
 */
function matchesOrderNumber(reference, orderNumber) {
  const ref = alnum(reference);
  const order = alnum(orderNumber);
  if (!ref || !order) return false;
  if (ref === order) return true;
  if (!ref.endsWith(order)) return false;
  const before = ref[ref.length - order.length - 1];
  return /\d/.test(order[0]) ? !/\d/.test(before) : false;
}

/**
 * What kind of PayPal id this is, from its documented shape.
 *  - INV2-XXXX-XXXX-XXXX-XXXX → invoice
 *  - PP-D-12345 / PP-R-… → dispute
 *  - 17 upper-case letters/digits → capture / transaction id (or an order id: same shape)
 */
function idKind(id) {
  const value = String(id || "").trim().toUpperCase();
  if (/^INV2(-[A-Z0-9]{4}){4}$/.test(value)) return "invoice";
  if (/^PP-[A-Z]+-\d+$/.test(value)) return "dispute";
  if (/^[A-Z0-9]{17}$/.test(value)) return "transaction";
  return null;
}

module.exports = {
  PROVIDER,
  normalizeCapture,
  normalizeUncapturedOrder,
  normalizeTransaction,
  normalizeRefund,
  refundsOfCapture,
  captureIdsOf,
  payerIdentity,
  matchesOrderNumber,
  idKind,
};
