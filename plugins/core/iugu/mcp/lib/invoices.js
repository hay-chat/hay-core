/**
 * Iugu invoice (fatura) → payment_provider contract shapes, plus customer and
 * subscription summaries and the input normalisers the tools share.
 *
 * Contract: @hay/plugin-sdk/payment-provider (README.md there).
 *
 * Iugu keeps one invoice per charge: the refund lives on the invoice itself
 * (`refunded_cents`, `refunded_at_iso`, `pix.end_to_end_refund_id`), with no
 * refund objects or ids of their own.
 *
 * @see https://dev.iugu.com/reference/buscar-fatura   invoice object
 * @see https://dev.iugu.com/reference/status          invoice status list
 * @see https://dev.iugu.com/docs/estorno              refund rules per method
 * @see https://dev.iugu.com/reference/buscar-assinatura
 * @see https://dev.iugu.com/reference/buscar-cliente
 */

const { z } = require("zod");
const { fromCents } = require("@hay/plugin-sdk/payment-provider");

const PROVIDER = "iugu";
const CURRENCY = "BRL";
const TIME_ZONE = "America/Sao_Paulo";

/** Iugu invoice status → contract PAYMENT_STATUSES (before the refund adjustment). */
const PAYMENT_STATUS = {
  draft: "pending",
  pending: "pending",
  partially_paid: "pending",
  in_analysis: "authorized",
  paid: "paid",
  externally_paid: "paid",
  refunded: "refunded",
  canceled: "cancelled",
  expired: "cancelled",
  in_protest: "in_dispute",
  // The payer won the card dispute; the money went back through the card network.
  chargeback: "in_dispute",
};

/** Unpaid statuses whose Pix / boleto can still be paid. */
const PAYABLE_STATUSES = ["pending", "partially_paid"];
/** Statuses Iugu makes a second copy of (pending: 2ª via; expired: reemissão). */
const DUPLICABLE_STATUSES = ["pending", "expired"];

/** Iugu ids are 32 hex characters, e.g. "EBB161AAB22849BFA047D5F1DF55AEE9". */
const IUGU_ID_PATTERN = /^[0-9A-Fa-f]{32}$/;

const iuguId = (what, example) =>
  z
    .string()
    .trim()
    .regex(IUGU_ID_PATTERN, `An Iugu ${what} id is 32 letters and digits, e.g. "${example}"`)
    .transform((s) => s.toUpperCase());

const INVOICE_ID = iuguId("invoice", "EBB161AAB22849BFA047D5F1DF55AEE9").describe(
  'Iugu invoice id (32 characters), e.g. "EBB161AAB22849BFA047D5F1DF55AEE9". Get it from ' +
    "iugu_find_customer or iugu_find_payments.",
);
const SUBSCRIPTION_ID = iuguId("subscription", "282BF13F9DBF4D3D8C5D344FEA370F78").describe(
  'Iugu subscription id (32 characters), e.g. "282BF13F9DBF4D3D8C5D344FEA370F78". Get it from ' +
    "iugu_find_customer.",
);

const lower = (value) => String(value || "").toLowerCase();
const onlyDigits = (value) => String(value ?? "").replace(/\D/g, "");

/** Iugu's invoice variables as a map ({ variable, value } pairs). */
function variable(invoice, name) {
  const found = (invoice.variables || []).find((v) => v && v.variable === name);
  return found ? found.value : null;
}

function methodFromText(text) {
  const t = lower(text);
  if (!t) return null;
  if (t.includes("pix")) return "pix";
  if (t.includes("credit_card") || t.includes("card")) return "card";
  if (t.includes("bank_slip") || t.includes("boleto")) return "boleto";
  return null;
}

/**
 * How the invoice was (or will be) paid. A paid invoice says so in
 * `payment_method` (also kept as the `payment_method` variable, e.g.
 * "iugu_pix"); card and Pix data are a fallback. An unpaid invoice that
 * accepts several methods is "other".
 */
function methodOf(invoice) {
  const paidWith =
    methodFromText(invoice.payment_method) || methodFromText(variable(invoice, "payment_method"));
  if (paidWith) return paidWith;
  if (invoice.credit_card_last_4 || invoice.credit_card_brand || invoice.credit_card_tid)
    return "card";
  if (invoice.pix?.end_to_end_id) return "pix";
  const accepted = Array.isArray(invoice.payable_with)
    ? invoice.payable_with
    : String(invoice.payable_with || "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
  if (accepted.length === 1 && accepted[0] !== "all") return methodFromText(accepted[0]) || "other";
  return "other";
}

const cents = (value) =>
  Number.isFinite(Number(value)) && value !== null ? Math.round(Number(value)) : 0;

/** Cents the payer paid on this invoice. */
function paidCents(invoice) {
  const paid = cents(invoice.paid_cents) || cents(invoice.total_paid_cents);
  if (paid) return paid;
  return ["paid", "refunded", "in_protest", "chargeback"].includes(lower(invoice.status))
    ? cents(invoice.total_cents)
    : 0;
}

/** Cents refunded. A `refunded` invoice with no amount recorded counts as fully refunded. */
function refundedCents(invoice) {
  const refunded = cents(invoice.refunded_cents);
  if (refunded) return refunded;
  return lower(invoice.status) === "refunded" ? paidCents(invoice) : 0;
}

/**
 * The invoice's refund in the contract's Refund shape, or none. Iugu records
 * one refunded total per invoice and has no "processing" state: a refund it
 * records is done on its side (card: the issuer shows it later).
 */
function invoiceRefunds(invoice) {
  const amount = refundedCents(invoice);
  if (!amount) return [];
  return [
    {
      refundId: invoice.pix?.end_to_end_refund_id || null,
      status: "succeeded",
      providerStatus: invoice.status || null,
      amount: fromCents(amount),
      createdAt: invoice.refunded_at_iso || null,
    },
  ];
}

/** True when Iugu can refund this invoice through the API (paid by Pix or card). */
function refundableMethod(method) {
  return method === "pix" || method === "card";
}

/** An Iugu invoice in the contract's normalised shape (never carries a Pix code or link). */
function normalizeInvoice(invoice) {
  const providerStatus = lower(invoice.status) || null;
  const method = methodOf(invoice);
  const paid = paidCents(invoice);
  const refunded = refundedCents(invoice);
  let status = PAYMENT_STATUS[providerStatus] || "pending";
  if ((status === "paid" || status === "refunded") && refunded > 0) {
    status = refunded >= paid ? "refunded" : "partially_refunded";
  }
  const refundable =
    providerStatus === "paid" &&
    refundableMethod(method) &&
    (status === "paid" || (status === "partially_refunded" && method === "card"));
  return {
    provider: PROVIDER,
    paymentId: String(invoice.id),
    orderReference: invoice.order_id || invoice.external_reference || null,
    status,
    providerStatus,
    providerStatusDetail: null,
    method,
    amount: fromCents(paid || cents(invoice.total_cents)),
    currency: invoice.currency || CURRENCY,
    refundedAmount: fromCents(refunded),
    refundableAmount: refundable ? fromCents(Math.max(0, paid - refunded)) : 0,
    createdAt: invoice.created_at_iso || null,
    paidAt: invoice.paid_at || null,
    dueDate: invoice.due_date || null,
    overdue: PAYABLE_STATUSES.includes(providerStatus) && isPastDue(invoice.due_date),
    subscriptionId: invoice.subscription_id || null,
    refunds: invoiceRefunds(invoice),
  };
}

/** Short invoice line for lists. */
function invoiceLine(p) {
  return {
    paymentId: p.paymentId,
    status: p.status,
    providerStatus: p.providerStatus,
    method: p.method,
    amount: p.amount,
    currency: p.currency,
    dueDate: p.dueDate,
    overdue: p.overdue,
    paidAt: p.paidAt,
    refundedAmount: p.refundedAmount,
    subscriptionId: p.subscriptionId,
  };
}

/** Phone as Iugu splits it ("11" + "971113024"), joined for matching. */
const joinPhone = (prefix, phone) => (phone ? `${prefix || ""}${phone}` : null);

/** Emails and phones Iugu holds on an invoice (for the identity gate). */
function invoiceContacts(invoice) {
  return {
    emails: [invoice.email, invoice.payer_email].filter(Boolean),
    phones: [joinPhone(invoice.payer_phone_prefix, invoice.payer_phone)].filter(Boolean),
  };
}

/** Emails and phones Iugu holds on a customer (cc_emails are copies, not the customer). */
function customerContacts(customer) {
  return {
    emails: [customer?.email].filter(Boolean),
    phones: [joinPhone(customer?.phone_prefix, customer?.phone)].filter(Boolean),
  };
}

/** Mask a CPF/CNPJ for display: only the last digits, enough to confirm with the customer. */
function maskDocument(cpfCnpj) {
  const d = onlyDigits(cpfCnpj);
  if (!d) return null;
  return `${"*".repeat(Math.max(0, d.length - 4))}${d.slice(-4)}`;
}

/** The customer fields a support reply needs (no notes, custom variables, address or full CPF). */
function summarizeCustomer(customer) {
  return {
    customerId: customer.id,
    name: customer.name || null,
    email: customer.email || null,
    document: maskDocument(customer.cpf_cnpj),
    createdAt: customer.created_at || null,
  };
}

/**
 * The subscription fields a support reply needs. Its recent invoices lose
 * their payment links: those go out only through iugu_resend_payment.
 */
function summarizeSubscription(s) {
  const suspended = Boolean(s.suspended);
  const active = Boolean(s.active) && !suspended;
  return {
    subscriptionId: s.id,
    status: suspended ? "suspended" : active ? "active" : "inactive",
    active,
    suspended,
    plan: s.plan_name || s.plan_identifier || null,
    value: fromCents(cents(s.price_cents)),
    currency: s.currency || CURRENCY,
    payableWith: s.payable_with || null,
    inTrial: Boolean(s.in_trial),
    expiresAt: s.expires_at || null,
    lastCycleAt: s.cycled_at || null,
    cyclesCount: s.cycles_count ?? null,
    maxCycles: s.max_cycles || null,
    createdAt: s.created_at || null,
    customerId: s.customer_id || null,
    recentInvoices: (s.recent_invoices || []).map((i) => ({
      paymentId: i.id,
      dueDate: i.due_date || null,
      providerStatus: i.status || null,
      total: i.total || null,
    })),
  };
}

/** A CPF (11 digits) or CNPJ (14 digits) from whatever the customer typed, or null. */
function normalizeDocument(value) {
  const d = onlyDigits(value);
  return d.length === 11 || d.length === 14 ? d : null;
}

/**
 * Turn store order references into lookups: Iugu invoice ids are fetched
 * directly, anything else (and the order id) is searched as the invoice's
 * order_id and external id.
 *
 * @returns {{ ids: string[], references: string[] }}
 */
function candidateReferences({ paymentIds = [], orderId } = {}) {
  const ids = new Set();
  const refs = new Set();
  for (const raw of paymentIds) {
    for (const part of String(raw ?? "")
      .split(/[\s,;|]+/)
      .filter(Boolean)) {
      if (IUGU_ID_PATTERN.test(part)) ids.add(part.toUpperCase());
      else refs.add(part);
    }
  }
  const order = String(orderId ?? "")
    .trim()
    .replace(/^#/, "");
  if (order) refs.add(order);
  return { ids: [...ids], references: [...refs] };
}

/** YYYY-MM-DD for today in Brazil. */
function todayInBrazil(now = new Date()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: TIME_ZONE }).format(now);
}

function isPastDue(dueDate, now = new Date()) {
  return (
    typeof dueDate === "string" &&
    /^\d{4}-\d{2}-\d{2}$/.test(dueDate) &&
    dueDate < todayInBrazil(now)
  );
}

/** YYYY-MM-DD `days` after a YYYY-MM-DD date. */
function addDays(isoDate, days) {
  const d = new Date(`${isoDate}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** "2026-12-20", "20/12/2026" or "20/12" → "2026-12-20"; null when unreadable or not a real date. */
function normalizeDueDate(input, now = new Date()) {
  const value = String(input || "").trim();
  let y;
  let m;
  let d;
  let match = value.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (match) [, y, m, d] = match;
  else {
    match = value.match(/^(\d{1,2})\/(\d{1,2})(?:\/(\d{4}))?$/);
    if (!match) return null;
    [, d, m, y] = match;
    y = y || todayInBrazil(now).slice(0, 4);
  }
  const iso = `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  const check = new Date(`${iso}T12:00:00Z`);
  return Number.isNaN(check.getTime()) || check.toISOString().slice(0, 10) !== iso ? null : iso;
}

module.exports = {
  PROVIDER,
  CURRENCY,
  PAYABLE_STATUSES,
  DUPLICABLE_STATUSES,
  INVOICE_ID,
  SUBSCRIPTION_ID,
  normalizeInvoice,
  invoiceLine,
  invoiceContacts,
  customerContacts,
  summarizeCustomer,
  summarizeSubscription,
  normalizeDocument,
  candidateReferences,
  methodOf,
  paidCents,
  refundedCents,
  refundableMethod,
  todayInBrazil,
  addDays,
  normalizeDueDate,
};
