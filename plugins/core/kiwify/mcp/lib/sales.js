/**
 * Kiwify sales: find a buyer's sales and shape them for a support reply.
 *
 * GET /v1/sales needs start_date and end_date (at most 90 days apart) and has
 * no buyer filter, so a search walks 90-day windows back from today with
 * view_full_sale_details=true and matches the buyer in code. The scan is capped
 * (MAX_REQUESTS) to stay well inside Kiwify's 100 calls/minute.
 * @see https://docs.kiwify.com.br/api-reference/sales/list.md
 * @see https://docs.kiwify.com.br/api-reference/sales/single.md
 *
 * Amounts in the API are integer cents. Personal data a reply never needs
 * (CPF/CNPJ, phone, address, card holder) is matched on but never returned.
 */

const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { sameEmail, samePhone, digits } = require("@hay/plugin-sdk/identity");
const { kwApi } = require("./client");

const PAGE_SIZE = 100;
const WINDOW_DAYS = 90;
const MAX_DAYS = 365;
const MAX_REQUESTS = 12;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Brazil has had no daylight saving since 2019: São Paulo is UTC-3 all year. */
const SAO_PAULO_OFFSET_MS = -3 * 60 * 60 * 1000;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const STATUS = {
  paid: { group: "paid", label: "Paid" },
  approved: { group: "paid", label: "Approved" },
  authorized: { group: "awaiting_payment", label: "Card authorized, not yet captured" },
  waiting_payment: { group: "awaiting_payment", label: "Waiting for payment" },
  pending: { group: "awaiting_payment", label: "Pending" },
  processing: { group: "awaiting_payment", label: "Payment processing" },
  refused: { group: "refused", label: "Payment refused" },
  refund_requested: { group: "refund_in_progress", label: "Refund requested" },
  pending_refund: { group: "refund_in_progress", label: "Refund being processed" },
  refunded: { group: "refunded", label: "Refunded" },
  chargedback: { group: "chargeback", label: "Chargeback" },
};

const PAYMENT_METHOD = {
  pix: "Pix",
  boleto: "Boleto",
  credit_card: "Credit card",
  card_pix: "Card + Pix",
  automatic_pix: "Pix Automático",
  paypal: "PayPal",
  bnpl: "Buy now, pay later",
};

const money = (cents) => (Number.isFinite(Number(cents)) ? Math.round(Number(cents)) / 100 : null);

/** YYYY-MM-DD in São Paulo time. */
function spDay(date) {
  return new Date(date.getTime() + SAO_PAULO_OFFSET_MS).toISOString().slice(0, 10);
}

/**
 * The [start, end] day windows (YYYY-MM-DD, at most 90 days each) covering the
 * last `days` days up to today, newest first.
 */
function dayWindows(days, now = new Date()) {
  const total = Math.min(Math.max(Math.round(days) || WINDOW_DAYS, 1), MAX_DAYS);
  const windows = [];
  let covered = 0;
  while (covered < total) {
    const span = Math.min(WINDOW_DAYS, total - covered);
    const end = new Date(now.getTime() - covered * DAY_MS);
    const start = new Date(end.getTime() - (span - 1) * DAY_MS);
    windows.push({ start: spDay(start), end: spDay(end) });
    covered += span;
  }
  return windows;
}

const customerOf = (sale) => sale?.customer || {};

/** Emails and phones on a sale, for the identity gate. */
function saleIdentity(sale) {
  const c = customerOf(sale);
  return { emails: [c.email].filter(Boolean), phones: [c.mobile].filter(Boolean) };
}

/** The buyer's CPF or CNPJ on the sale, digits only ("" when none). */
const saleDocument = (sale) => digits(customerOf(sale).cpf || customerOf(sale).cnpj);

/** True when the given CPF/CNPJ is the buyer's on this sale. */
function documentMatches(sale, document) {
  const given = digits(document);
  return given.length >= 11 && given === saleDocument(sale);
}

/** A Brazilian phone without +55 and formatting: DDD + number (10–11 digits), else "". */
function nationalPhone(phone) {
  let d = digits(phone);
  if (d.length >= 12 && d.startsWith("55")) d = d.slice(2);
  return d.length === 10 || d.length === 11 ? d : "";
}

/**
 * The Pix key a boleto refund may go to: only one that IS the buyer's own CPF/CNPJ,
 * email or phone on this sale, returned as Kiwify should receive it (the sale's
 * email, the document's digits, the phone as +55DDDNUMBER). null for any other key
 * (a random key, someone else's CPF): the money would leave for an account nobody
 * can tie to the buyer.
 */
function buyerPixKey(sale, pixKey) {
  const key = String(pixKey || "").trim();
  if (!key) return null;
  const c = customerOf(sale);
  if (key.includes("@")) return sameEmail(c.email, key) ? { type: "email", key: c.email } : null;
  const document = saleDocument(sale);
  if (document && digits(key) === document) return { type: "document", key: document };
  const phone = nationalPhone(c.mobile);
  if (phone && nationalPhone(key) === phone) return { type: "phone", key: `+55${phone}` };
  return null;
}

/** True when `order` names this sale by id or by the reference the buyer sees. */
function saleMatchesOrder(sale, order) {
  const q = String(order || "").trim().replace(/^#/, "");
  if (!q) return false;
  return (
    String(sale.id || "").toLowerCase() === q.toLowerCase() ||
    String(sale.reference || "").toLowerCase() === q.toLowerCase()
  );
}

/** Does the sale belong to a buyer with any of these identifiers? */
function saleMatchesBuyer(sale, { email, phone, document }) {
  const c = customerOf(sale);
  return Boolean(
    (email && sameEmail(c.email, email)) ||
      (phone && samePhone(c.mobile, phone)) ||
      (document && documentMatches(sale, document)),
  );
}

/**
 * Walk the sales of the last `days` days and keep those `match` accepts.
 * Stops early once `limit` matches are found.
 * @returns {Promise<{ sales: object[], truncated: boolean, from: string, to: string }>}
 */
async function scanSales(match, { days = WINDOW_DAYS, limit = Infinity, now = new Date() } = {}) {
  const windows = dayWindows(days, now);
  const sales = [];
  let requests = 0;
  for (const window of windows) {
    for (let page = 1; ; page += 1) {
      if (requests >= MAX_REQUESTS) {
        return { sales, truncated: true, from: window.start, to: windows[0].end };
      }
      requests += 1;
      const res = await kwApi("GET", "/sales", {
        scope: "sales",
        query: {
          start_date: window.start,
          end_date: window.end,
          view_full_sale_details: "true",
          page_size: PAGE_SIZE,
          page_number: page,
        },
      });
      const rows = Array.isArray(res?.data) ? res.data : [];
      for (const sale of rows) {
        if (match(sale)) sales.push(sale);
        if (sales.length >= limit) {
          return { sales, truncated: false, from: window.start, to: windows[0].end };
        }
      }
      const count = Number(res?.pagination?.count);
      const more = Number.isFinite(count) ? page * PAGE_SIZE < count : rows.length === PAGE_SIZE;
      if (!more || !rows.length) break;
    }
  }
  return { sales, truncated: false, from: windows[windows.length - 1].start, to: windows[0].end };
}

/**
 * One sale by its id (fetched directly) or by the short reference the buyer
 * sees on their receipt (searched in the last `days` days).
 */
async function loadSale(order, { days = WINDOW_DAYS, now } = {}) {
  const q = String(order || "").trim().replace(/^#/, "");
  if (!q) throw toolError("BAD_INPUT", "Pass the order: the sale id or the order code the buyer sees.");
  if (UUID_RE.test(q)) {
    try {
      return await kwApi("GET", `/sales/${encodeURIComponent(q)}`, { scope: "sales" });
    } catch (err) {
      if (err?.status === 404) throw notFound(q);
      throw err;
    }
  }
  const { sales, truncated } = await scanSales((s) => saleMatchesOrder(s, q), {
    days,
    limit: 1,
    now,
  });
  if (sales.length) return sales[0];
  throw notFound(q, truncated);
}

function notFound(order, truncated = false) {
  return toolError(
    "NOT_FOUND",
    `No Kiwify sale with the order "${order}"${truncated ? " in the sales searched so far" : ""}. ` +
      "Ask the buyer to check the order code in their purchase email, or search their sales " +
      "by email with kiwify_find_sales (pass a larger `days` for older purchases).",
    { details: { field: "order" } },
  );
}

/** What the buyer paid: the charged amount, else the product's base price. */
function chargedAmount(sale) {
  const p = sale.payment || {};
  const cents = p.charge_amount ?? p.product_base_price ?? null;
  return {
    amount: cents === null ? null : money(cents),
    currency: p.charge_currency || p.product_base_currency || sale.currency || null,
  };
}

const statusGroup = (sale) => STATUS[sale.status]?.group || "other";

/**
 * Whether the buyer should have access to the product. Kiwify reports it only
 * for Parcelado plans; otherwise it follows the sale status (access is granted
 * on payment and removed by a refund or chargeback).
 */
function accessOf(sale) {
  const reported = sale.scheduled_installment?.customer_access;
  const loginEmail = customerOf(sale).email || null;
  if (reported && typeof reported.has_access === "boolean") {
    return { hasAccess: reported.has_access, source: "kiwify", loginEmail };
  }
  const group = statusGroup(sale);
  const byGroup = {
    paid: true,
    refund_in_progress: true,
    awaiting_payment: false,
    refused: false,
    refunded: false,
    chargeback: false,
  };
  return {
    hasAccess: Object.prototype.hasOwnProperty.call(byGroup, group) ? byGroup[group] : null,
    source: "sale_status",
    loginEmail,
  };
}

/** Can this sale be refunded through the API, and what does it need? */
function refundability(sale, now = new Date()) {
  const group = statusGroup(sale);
  const created = Date.parse(sale.approved_date || sale.created_at || "");
  const daysSincePurchase = Number.isFinite(created)
    ? Math.floor((now.getTime() - created) / DAY_MS)
    : null;
  const reasons = {
    refunded: "already refunded",
    refund_in_progress: "a refund is already in progress",
    chargeback: "the buyer opened a chargeback with their card issuer",
    awaiting_payment: "it has not been paid",
    refused: "the payment was refused, so nothing was charged",
  };
  const refundable = group === "paid";
  return {
    refundable,
    reason: refundable ? null : reasons[group] || `its status is ${sale.status}`,
    needsPixKey: refundable && sale.payment_method === "boleto",
    daysSincePurchase,
  };
}

function installmentPlanOf(sale) {
  const plan = sale.scheduled_installment;
  if (!plan) return null;
  return {
    planId: plan.id || null,
    status: plan.status || null,
    installment: plan.installment_number ?? null,
    of: plan.installment_quantity ?? null,
    nextChargeDate: plan.next_charge_date || null,
    installmentAmount: money(plan.installment_amount),
    totalAmount: money(plan.total_amount),
  };
}

/** A sale in the few fields a support reply needs (no CPF, phone, address or card holder). */
function shapeSale(sale, now = new Date()) {
  const { amount, currency } = chargedAmount(sale);
  const method = sale.payment_method || null;
  const isCard = method === "credit_card" || method === "card_pix";
  const waitingBoleto = method === "boleto" && statusGroup(sale) === "awaiting_payment";
  return {
    saleId: sale.id,
    orderCode: sale.reference || null,
    createdAt: sale.created_at || null,
    paidAt: sale.approved_date || null,
    product: { id: sale.product?.id || null, name: sale.product?.name || null },
    status: sale.status || null,
    statusLabel: STATUS[sale.status]?.label || sale.status || null,
    paymentMethod: method,
    paymentMethodLabel: PAYMENT_METHOD[method] || method,
    card: isCard
      ? {
          brand: sale.card_type || null,
          last4: sale.card_last_digits || null,
          rejectionReason: sale.card_rejection_reason || null,
        }
      : undefined,
    installments: sale.installments ?? null,
    amount,
    currency,
    boletoUrl: waitingBoleto ? sale.boleto_url || null : undefined,
    refundedAt: sale.refunded_at || null,
    buyer: { name: customerOf(sale).name || null, email: customerOf(sale).email || null },
    access: accessOf(sale),
    installmentPlan: installmentPlanOf(sale) || undefined,
    refund: refundability(sale, now),
  };
}

const newestFirst = (a, b) =>
  String(b.created_at || "").localeCompare(String(a.created_at || ""));

module.exports = {
  STATUS,
  PAYMENT_METHOD,
  UUID_RE,
  MAX_DAYS,
  money,
  spDay,
  dayWindows,
  scanSales,
  loadSale,
  saleIdentity,
  documentMatches,
  buyerPixKey,
  saleMatchesOrder,
  saleMatchesBuyer,
  statusGroup,
  accessOf,
  refundability,
  shapeSale,
  chargedAmount,
  newestFirst,
};
