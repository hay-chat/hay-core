/**
 * Hotmart domain helpers: purchase and subscription statuses in plain words,
 * the searches the tools share, and the shapes they return.
 *
 * Endpoints (all under https://developers.hotmart.com, Bearer token):
 *   GET /payments/api/v1/sales/history        purchases (filters: buyer_email, transaction, transaction_status, start/end_date)
 *     @see https://developers.hotmart.com/docs/en/v1/sales/sales-history/
 *   GET /payments/api/v1/sales/users          sale participants (buyer phone)
 *     @see https://developers.hotmart.com/docs/en/v1/sales/sales-users/
 *   GET /payments/api/v1/subscriptions        subscriptions (filters: subscriber_email, subscriber_code, transaction, accession_date)
 *     @see https://developers.hotmart.com/docs/en/v1/subscription/get-subscribers/
 *   GET /payments/api/v1/subscriptions/:subscriber_code/purchases
 *     @see https://developers.hotmart.com/docs/en/v1/subscription/get-subscription-purchases/
 */

const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { hmApi, hmListAll, itemsOf } = require("./client");
const { toDate, isoDay, money, mapLimit } = require("./format");

/**
 * Hotmart was founded in 2011: a start date before it covers every purchase.
 * Explicit dates matter: without them the subscriptions endpoint only looks at
 * the last 30 days.
 */
const HISTORY_START_MS = Date.UTC(2011, 0, 1);

// ─────────────────────────── purchases ───────────────────────────

/**
 * Every purchase status the sales endpoints return, with what it means for the
 * customer. Hotmart spells UNDER_ANALISYS that way.
 */
const PURCHASE_STATUS = {
  APPROVED: "paid; the buyer has access",
  COMPLETE: "paid; the guarantee (refund) period is over",
  WAITING_PAYMENT: "waiting for payment (boleto, Pix or bank transfer not paid yet)",
  PRINTED_BILLET: "boleto issued, waiting for payment",
  PROCESSING_TRANSACTION: "payment being processed",
  UNDER_ANALISYS: "payment under review by Hotmart's risk team",
  STARTED: "checkout started but not finished",
  PRE_ORDER: "pre-order, not charged yet",
  EXPIRED: "expired: the boleto or Pix was not paid in time",
  CANCELLED: "cancelled: the payment was refused or cancelled",
  NO_FUNDS: "card declined (no funds)",
  BLOCKED: "blocked by Hotmart",
  OVERDUE: "overdue: an instalment or recurring payment is late",
  REFUNDED: "refunded",
  PARTIALLY_REFUNDED: "partially refunded",
  CHARGEBACK: "chargeback: the buyer disputed the charge with their card issuer",
  PROTESTED: "the buyer opened a complaint or refund dispute with Hotmart",
};
const ALL_PURCHASE_STATUSES = Object.keys(PURCHASE_STATUS);

/** What a customer may call a status → the Hotmart statuses it covers. */
const STATUS_GROUPS = {
  paid: ["APPROVED", "COMPLETE"],
  approved: ["APPROVED", "COMPLETE"],
  pending: ["WAITING_PAYMENT", "PRINTED_BILLET", "PROCESSING_TRANSACTION", "UNDER_ANALISYS", "STARTED"],
  waiting: ["WAITING_PAYMENT", "PRINTED_BILLET", "PROCESSING_TRANSACTION", "UNDER_ANALISYS", "STARTED"],
  boleto: ["WAITING_PAYMENT", "PRINTED_BILLET"],
  refunded: ["REFUNDED", "PARTIALLY_REFUNDED"],
  chargeback: ["CHARGEBACK", "PROTESTED"],
  dispute: ["CHARGEBACK", "PROTESTED"],
  expired: ["EXPIRED"],
  cancelled: ["CANCELLED", "NO_FUNDS", "BLOCKED"],
  failed: ["CANCELLED", "NO_FUNDS", "BLOCKED", "EXPIRED"],
  overdue: ["OVERDUE"],
};

const PAID = new Set(["APPROVED", "COMPLETE"]);
const BILLET_TYPES = new Set(["BILLET", "FINANCED_BILLET"]);
const BANK_ONLY_REFUND_METHODS = new Set(["SEPA_DIRECT_DEBIT", "BACS_DIRECT_DEBIT"]);

/** The Hotmart statuses a status filter means; null = every status. */
function statusesFor(filter) {
  if (!filter) return null;
  const key = String(filter).trim().toLowerCase().replace(/[^a-z_]/g, "");
  if (STATUS_GROUPS[key]) return STATUS_GROUPS[key];
  const upper = key.toUpperCase();
  if (PURCHASE_STATUS[upper]) return [upper];
  if (upper === "UNDER_ANALYSIS") return ["UNDER_ANALISYS"];
  throw toolError(
    "BAD_INPUT",
    `Unknown status "${filter}". Use one of: ${Object.keys(STATUS_GROUPS).join(", ")}, or leave it out.`,
    { details: { field: "status" } },
  );
}

/** Guarantee (refund) window of a purchase, from warranty_expire_date. */
function guaranteeOf(purchase, now = new Date()) {
  const endsAt = toDate(purchase?.warranty_expire_date);
  if (!endsAt) return { endsOn: null, open: null, daysLeft: null };
  const open = PAID.has(purchase.status) && endsAt > now;
  return {
    endsOn: isoDay(endsAt.getTime()),
    open,
    daysLeft: open ? Math.ceil((endsAt - now) / 86400000) : 0,
  };
}

/** What the agent needs from one sales/history item. */
function shapePurchase(item, now = new Date()) {
  const p = item.purchase || {};
  const status = p.status || "UNKNOWN";
  return {
    transaction: p.transaction,
    product: item.product?.name ?? null,
    productId: item.product?.id ?? null,
    status,
    statusMeaning: PURCHASE_STATUS[status] ?? "unknown status",
    orderedOn: isoDay(p.order_date),
    approvedOn: isoDay(p.approved_date),
    total: money(p.price),
    amount: p.price?.value ?? null,
    currency: p.price?.currency_code ?? null,
    paymentType: p.payment?.type ?? null,
    paymentMethod: p.payment?.method ?? null,
    installments: p.payment?.installments_number ?? null,
    isSubscription: Boolean(p.is_subscription),
    recurrenceNumber: p.recurrency_number ?? null,
    offerCode: p.offer?.code ?? null,
    guarantee: guaranteeOf(p, now),
    buyer: { name: item.buyer?.name ?? null, email: item.buyer?.email ?? null },
  };
}

const sortNewestFirst = (a, b) =>
  (toDate(b.purchase?.order_date)?.getTime() ?? 0) - (toDate(a.purchase?.order_date)?.getTime() ?? 0);

/**
 * A buyer's purchases. Without a transaction or status filter Hotmart returns
 * only APPROVED and COMPLETE sales, so to answer "what happened to my order"
 * we ask once per status (at most 4 in flight; the limit is 500 calls/minute).
 */
async function purchasesByEmail(email, { statuses, now = new Date() } = {}) {
  const wanted = statuses ?? ALL_PURCHASE_STATUSES;
  const base = {
    buyer_email: email,
    start_date: HISTORY_START_MS,
    end_date: now.getTime(),
  };
  const pages = await mapLimit(wanted, 4, (status) =>
    hmListAll("/payments/api/v1/sales/history", { ...base, transaction_status: status }, { maxPages: 2 }),
  );
  const seen = new Map();
  for (const { items } of pages) {
    for (const item of items) {
      const key = item.purchase?.transaction;
      if (key && !seen.has(key)) seen.set(key, item);
    }
  }
  return {
    items: [...seen.values()].sort(sortNewestFirst),
    truncated: pages.some((p) => p.truncated),
  };
}

/**
 * One purchase by transaction code, any status, or NOT_FOUND. Only an item whose
 * own transaction code is the one asked for counts: if Hotmart answers with
 * other purchases, none of them is taken in its place (the identity check and
 * any refund would otherwise act on different purchases).
 */
async function purchaseByTransaction(transaction, now = new Date()) {
  const res = await hmApi("GET", "/payments/api/v1/sales/history", {
    query: { transaction, start_date: HISTORY_START_MS, end_date: now.getTime() },
  });
  const wanted = String(transaction).toUpperCase();
  const item = itemsOf(res).find((i) => String(i.purchase?.transaction || "").toUpperCase() === wanted);
  if (!item) {
    throw toolError(
      "NOT_FOUND",
      `No purchase ${transaction} in this Hotmart account. Check the code in the purchase ` +
        "confirmation email (it starts with HP), or look the purchases up by email.",
      { details: { field: "transaction" } },
    );
  }
  return item;
}

/**
 * The buyer's emails and phones on a purchase, to check who may open it. The
 * phone is only on the participants endpoint, so it is read only when the
 * shopper gave a phone.
 */
async function buyerContacts(item, { withPhones = false } = {}) {
  const emails = [item.buyer?.email].filter(Boolean);
  const phones = [];
  if (withPhones && item.purchase?.transaction) {
    const res = await hmApi("GET", "/payments/api/v1/sales/users", {
      query: { transaction: item.purchase.transaction, start_date: HISTORY_START_MS },
    });
    for (const sale of itemsOf(res)) {
      for (const u of sale.users || []) {
        if (u.role !== "BUYER" || !u.user) continue;
        if (u.user.email) emails.push(u.user.email);
        if (u.user.cellphone) phones.push(u.user.cellphone);
        if (u.user.phone) phones.push(u.user.phone);
      }
    }
  }
  return { emails, phones };
}

// ───────────────────────── subscriptions ─────────────────────────

const SUBSCRIPTION_STATUS = {
  ACTIVE: "active; charges continue",
  STARTED: "started; waiting for the first payment",
  DELAYED: "payment late; Hotmart is retrying the charge",
  OVERDUE: "overdue; the last charge failed",
  INACTIVE: "inactive; no more charges",
  CANCELLED_BY_CUSTOMER: "cancelled by the subscriber",
  CANCELLED_BY_SELLER: "cancelled by the producer",
  CANCELLED_BY_ADMIN: "cancelled by Hotmart",
};
const CANCELLED_SUBSCRIPTION = new Set([
  "INACTIVE",
  "CANCELLED_BY_CUSTOMER",
  "CANCELLED_BY_SELLER",
  "CANCELLED_BY_ADMIN",
]);

const PERIOD = { 7: "weekly", 30: "monthly", 60: "every 2 months", 90: "quarterly", 180: "every 6 months", 360: "yearly" };

function shapeSubscription(s) {
  const cancelled = CANCELLED_SUBSCRIPTION.has(s.status);
  return {
    subscriberCode: s.subscriber_code,
    subscriptionId: s.subscription_id ?? null,
    status: s.status,
    statusMeaning: SUBSCRIPTION_STATUS[s.status] ?? "unknown status",
    product: s.product?.name ?? null,
    productId: s.product?.id ?? null,
    plan: s.plan?.name ?? null,
    billing: PERIOD[s.plan?.recurrency_period] ?? null,
    maxCharges: s.plan?.max_charge_cycles ?? null,
    price: money(s.price),
    startedOn: isoDay(s.accession_date),
    cancelledOn: cancelled ? isoDay(s.end_accession_date) : null,
    // For a cancelled subscription Hotmart reports the last day of access here.
    nextChargeOn: cancelled ? null : isoDay(s.date_next_charge),
    accessEndsOn: cancelled ? isoDay(s.date_next_charge) : null,
    trial: Boolean(s.trial),
    transaction: s.transaction ?? null,
    subscriber: { name: s.subscriber?.name ?? null, email: s.subscriber?.email ?? null },
  };
}

async function subscriptionsWhere(filter) {
  const { items } = await hmListAll(
    "/payments/api/v1/subscriptions",
    { ...filter, accession_date: HISTORY_START_MS },
    { maxPages: 2 },
  );
  return items;
}

/** The last few charges of a subscription, newest first. */
async function recentCharges(subscriberCode, limit = 3) {
  const res = await hmApi(
    "GET",
    `/payments/api/v1/subscriptions/${encodeURIComponent(subscriberCode)}/purchases`,
  );
  return itemsOf(res)
    .sort((a, b) => (toDate(b.approved_date)?.getTime() ?? 0) - (toDate(a.approved_date)?.getTime() ?? 0))
    .slice(0, limit)
    .map((c) => ({
      transaction: c.transaction,
      status: c.status,
      statusMeaning: PURCHASE_STATUS[c.status] ?? "unknown status",
      paidOn: isoDay(c.approved_date),
      amount: money(c.price),
      paymentType: c.payment_type ?? null,
      recurrenceNumber: c.recurrency_number ?? null,
      underGuarantee: c.under_warranty ?? null,
    }));
}

module.exports = {
  HISTORY_START_MS,
  PURCHASE_STATUS,
  ALL_PURCHASE_STATUSES,
  PAID,
  BILLET_TYPES,
  BANK_ONLY_REFUND_METHODS,
  SUBSCRIPTION_STATUS,
  CANCELLED_SUBSCRIPTION,
  statusesFor,
  guaranteeOf,
  shapePurchase,
  purchasesByEmail,
  purchaseByTransaction,
  buyerContacts,
  shapeSubscription,
  subscriptionsWhere,
  recentCharges,
};
