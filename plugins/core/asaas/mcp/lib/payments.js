/**
 * Asaas charge (cobrança) → payment_provider contract shapes, plus customer and
 * subscription summaries and the input normalisers the tools share.
 *
 * Contract: @hay/plugin-sdk/payment-provider (README.md there).
 *
 * @see https://docs.asaas.com/reference/list-payments   payment object + status enum
 * @see https://docs.asaas.com/docs/refunds              refunds array, PENDING / CANCELLED / DONE
 * @see https://docs.asaas.com/reference/list-subscriptions
 */

const { toCents, fromCents } = require("@hay/plugin-sdk/payment-provider");

const PROVIDER = "asaas";
const CURRENCY = "BRL"; // Asaas charges only in reais.

/** Asaas payment status → contract PAYMENT_STATUSES (before the refund adjustment). */
const PAYMENT_STATUS = {
  PENDING: "pending",
  OVERDUE: "pending",
  AWAITING_RISK_ANALYSIS: "pending",
  DUNNING_REQUESTED: "pending",
  RECEIVED: "paid",
  CONFIRMED: "paid",
  RECEIVED_IN_CASH: "paid",
  DUNNING_RECEIVED: "paid",
  REFUND_REQUESTED: "refunded",
  REFUND_IN_PROGRESS: "refunded",
  REFUNDED: "refunded",
  CHARGEBACK_REQUESTED: "in_dispute",
  CHARGEBACK_DISPUTE: "in_dispute",
  AWAITING_CHARGEBACK_REVERSAL: "in_dispute",
};

/** Provider statuses whose money went through Asaas and can be refunded there. */
const REFUNDABLE_PROVIDER_STATUSES = ["RECEIVED", "CONFIRMED"];
/** Unpaid statuses whose boleto / Pix can still be sent to the customer. */
const PAYABLE_PROVIDER_STATUSES = ["PENDING", "OVERDUE"];

/** Asaas refund status → contract REFUND_STATUSES. Only DONE means the money went back. */
const REFUND_STATUS = {
  DONE: "succeeded",
  CANCELLED: "failed",
  PENDING: "pending",
  AWAITING_CRITICAL_ACTION_AUTHORIZATION: "pending",
  AWAITING_CUSTOMER_EXTERNAL_AUTHORIZATION: "pending",
};

const upper = (value) => String(value || "").toUpperCase();

/**
 * Asaas date-times ("2026-12-01 10:28:40") carry no offset and are Brasília
 * time, which has had no daylight saving since 2019. Return ISO with -03:00 so
 * they compare correctly on a UTC host; dates without a time stay as they are.
 */
function brazilDateTime(value) {
  if (typeof value !== "string" || !value) return null;
  const m = value.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2})?)$/);
  return m ? `${m[1]}T${m[2]}-03:00` : value;
}

function methodOf(payment) {
  const type = upper(payment.billingType);
  if (type === "PIX") return "pix";
  if (type === "BOLETO") return "boleto";
  if (type === "CREDIT_CARD" || type === "DEBIT_CARD") return "card";
  return "other";
}

/**
 * Asaas refunds carry no id of their own. The Pix end-to-end id is the closest
 * stable handle; card and boleto refunds have none.
 */
function normalizeRefund(r) {
  return {
    refundId: r.endToEndIdentifier || null,
    status: REFUND_STATUS[upper(r.status)] || "pending",
    providerStatus: r.status || null,
    amount: Number(r.value) || 0,
    createdAt: brazilDateTime(r.dateCreated),
    effectiveAt: brazilDateTime(r.effectiveDate),
    receiptUrl: r.transactionReceiptUrl || null,
  };
}

/**
 * Cents refunded or being refunded: every refund that was not cancelled. A
 * REFUND_* status with no refunds listed counts as the whole charge.
 */
function refundedCents(payment) {
  const live = (payment.refunds || [])
    .filter((r) => upper(r.status) !== "CANCELLED")
    .reduce((sum, r) => sum + (toCents(r.value) || 0), 0);
  if (live === 0 && PAYMENT_STATUS[upper(payment.status)] === "refunded") {
    return toCents(payment.value) || 0;
  }
  return live;
}

/** An Asaas charge in the contract's normalised shape (never carries a Pix code or link). */
function normalizePayment(payment) {
  const paidCents = toCents(payment.value) || 0;
  const refunded = refundedCents(payment);
  let status = payment.deleted
    ? "cancelled"
    : PAYMENT_STATUS[upper(payment.status)] || "pending";
  if ((status === "paid" || status === "refunded") && refunded > 0) {
    status = refunded >= paidCents ? "refunded" : "partially_refunded";
  }
  const refundable =
    !payment.deleted &&
    REFUNDABLE_PROVIDER_STATUSES.includes(upper(payment.status)) &&
    (status === "paid" || status === "partially_refunded");
  return {
    provider: PROVIDER,
    paymentId: String(payment.id),
    orderReference: payment.externalReference || null,
    status,
    providerStatus: payment.status || null,
    providerStatusDetail: payment.deleted ? "DELETED" : null,
    method: methodOf(payment),
    amount: fromCents(paidCents),
    currency: CURRENCY,
    refundedAmount: fromCents(refunded),
    refundableAmount: refundable ? fromCents(Math.max(0, paidCents - refunded)) : 0,
    createdAt: payment.dateCreated || null,
    paidAt: payment.clientPaymentDate || payment.paymentDate || null,
    dueDate: payment.dueDate || null,
    overdue: upper(payment.status) === "OVERDUE",
    description: payment.description || null,
    invoiceNumber: payment.invoiceNumber || null,
    customerId: payment.customer || null,
    subscriptionId: payment.subscription || null,
    refunds: (payment.refunds || []).map(normalizeRefund),
  };
}

/** Emails and phones Asaas holds for a customer (for the identity gate). */
function customerContacts(customer) {
  const extra = String(customer?.additionalEmails || "")
    .split(/[,;\s]+/)
    .filter(Boolean);
  return {
    emails: [customer?.email, ...extra].filter(Boolean),
    phones: [customer?.mobilePhone, customer?.phone].filter(Boolean),
  };
}

/** Mask a CPF/CNPJ for display: only the last digits, enough to confirm with the customer. */
function maskDocument(cpfCnpj) {
  const d = onlyDigits(cpfCnpj);
  if (!d) return null;
  return `${"*".repeat(Math.max(0, d.length - 4))}${d.slice(-4)}`;
}

/** The customer fields a support reply needs (no address, no full CPF/CNPJ). */
function summarizeCustomer(customer) {
  return {
    customerId: customer.id,
    name: customer.name || null,
    email: customer.email || null,
    document: maskDocument(customer.cpfCnpj),
    personType: customer.personType || null,
    createdAt: customer.dateCreated || null,
  };
}

const CYCLE_LABEL = {
  WEEKLY: "weekly",
  BIWEEKLY: "every two weeks",
  MONTHLY: "monthly",
  BIMONTHLY: "every two months",
  QUARTERLY: "quarterly",
  SEMIANNUALLY: "every six months",
  YEARLY: "yearly",
};

function summarizeSubscription(s) {
  return {
    subscriptionId: s.id,
    status: s.deleted ? "REMOVED" : s.status || null,
    active: !s.deleted && upper(s.status) === "ACTIVE",
    description: s.description || null,
    value: Number(s.value) || 0,
    currency: CURRENCY,
    cycle: CYCLE_LABEL[upper(s.cycle)] || s.cycle || null,
    billingType: s.billingType || null,
    nextDueDate: s.nextDueDate || null,
    endDate: s.endDate || null,
    createdAt: s.dateCreated || null,
    customerId: s.customer || null,
  };
}

const onlyDigits = (value) => String(value ?? "").replace(/\D/g, "");

/** A CPF (11 digits) or CNPJ (14 digits) from whatever the customer typed, or null. */
function normalizeDocument(value) {
  const d = onlyDigits(value);
  return d.length === 11 || d.length === 14 ? d : null;
}

/** Asaas ids look like pay_…, cus_…, sub_…: trim and keep as typed. */
const ASAAS_ID = /^[a-z]{2,6}_[A-Za-z0-9]+$/;

/**
 * Turn store order references into lookups: Asaas ids are fetched directly,
 * anything else (and the order id) is searched as `externalReference`.
 *
 * @returns {{ ids: string[], externalReferences: string[] }}
 */
function candidateReferences({ paymentIds = [], orderId } = {}) {
  const ids = new Set();
  const refs = new Set();
  for (const raw of paymentIds) {
    for (const part of String(raw ?? "")
      .split(/[\s,;|]+/)
      .filter(Boolean)) {
      if (/^pay_[A-Za-z0-9]+$/.test(part)) ids.add(part);
      else refs.add(part);
    }
  }
  const order = String(orderId ?? "")
    .trim()
    .replace(/^#/, "");
  if (order) refs.add(order);
  return { ids: [...ids], externalReferences: [...refs] };
}

module.exports = {
  PROVIDER,
  CURRENCY,
  ASAAS_ID,
  REFUNDABLE_PROVIDER_STATUSES,
  PAYABLE_PROVIDER_STATUSES,
  normalizePayment,
  normalizeRefund,
  refundedCents,
  customerContacts,
  summarizeCustomer,
  summarizeSubscription,
  normalizeDocument,
  candidateReferences,
  methodOf,
  brazilDateTime,
};
