/**
 * Eduzz sales (MyEduzz "Vendas"): find a buyer's sales and shape them for a
 * support reply.
 *
 * GET /myeduzz/v1/sales needs startDate/endDate and filters by buyerEmail or
 * buyerDocument (CPF/CNPJ) on the server; it is paginated
 * ({ pages, page, itemsPerPage, totalItems, items }) and limited to
 * 30 requests/minute, so a search reads at most MAX_PAGES pages.
 * GET /myeduzz/v1/sales/:id opens one sale (with refund request details).
 * @see https://developers.eduzz.com/reference/api/get-myeduzz-v1-sales
 * @see https://developers.eduzz.com/reference/api/get-myeduzz-v1-sales-id
 *
 * Amounts are { currency, value } in currency units. Personal data a reply
 * never needs (CPF/CNPJ, phones, address) is matched on but never returned.
 */

const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { sameEmail, samePhone, digits } = require("@hay/plugin-sdk/identity");
const { eduzzApi } = require("./client");

const PAGE_SIZE = 50;
const MAX_PAGES = 3;
const DEFAULT_DAYS = 365;
const MAX_DAYS = 1825;
const DAY_MS = 24 * 60 * 60 * 1000;

const STATUS = {
  paid: { group: "paid", label: "Paid" },
  open: { group: "awaiting_payment", label: "Open, waiting for payment" },
  waitingPayment: { group: "awaiting_payment", label: "Waiting for payment" },
  processing: { group: "awaiting_payment", label: "Payment processing" },
  scheduled: { group: "awaiting_payment", label: "Payment scheduled" },
  recovering: { group: "awaiting_payment", label: "Unpaid, Eduzz is trying to recover the payment" },
  waitingRefund: { group: "refund_in_progress", label: "Refund requested, being processed" },
  refunded: { group: "refunded", label: "Refunded" },
  canceled: { group: "canceled", label: "Cancelled" },
  expired: { group: "canceled", label: "Expired without payment" },
  duplicated: { group: "canceled", label: "Duplicate of another invoice" },
  negotiated: { group: "other", label: "Debt negotiated" },
};

const PAYMENT_METHOD = {
  pix: "Pix",
  bankslip: "Boleto",
  creditCard: "Credit card",
  combinedPayment: "Combined payment",
  installmentBankslip: "Boleto in installments",
  eWallet: "Digital wallet",
  eduzzBalance: "Eduzz balance",
};

/** payment.detail values worth naming over the method (card brand, Pix Automático…). */
const PAYMENT_DETAIL = {
  automaticPix: "Pix Automático",
  paypal: "PayPal",
  multipleCards: "Multiple cards",
  pagdividido: "Split payment (PagDividido)",
  amexCreditCard: "Amex",
  dinersCreditCard: "Diners",
  discoverCreditCard: "Discover",
  eloCreditCard: "Elo",
  hipercardCreditCard: "Hipercard",
  hiperCreditCard: "Hiper",
  jcbCreditCard: "JCB",
  mastercardCreditCard: "Mastercard",
  unionpayCreditCard: "UnionPay",
  visaCreditCard: "Visa",
};

const statusGroup = (sale) => STATUS[sale?.status]?.group || "other";

/** "#12345678", "fatura 12345678", " 12345678 " → "12345678"; null when no id is in it. */
function cleanSaleId(value) {
  const s = String(value || "").trim();
  if (/^\d+$/.test(s)) return s;
  const match = s.match(/\d{4,}/);
  return match ? match[0] : null;
}

const buyerOf = (sale) => sale?.buyer || {};

/** Emails and phones on a sale, for the identity gate. */
function saleIdentity(sale) {
  const b = buyerOf(sale);
  return {
    emails: [b.email].filter(Boolean),
    phones: [b.phone, b.phone2, b.phone3].filter(Boolean),
  };
}

/** True when the given CPF/CNPJ is the buyer's on this sale. */
function documentMatches(sale, document) {
  const given = digits(document);
  return given.length >= 11 && given === digits(buyerOf(sale).document);
}

/** Does the sale belong to a buyer with any of these identifiers? */
function saleMatchesBuyer(sale, { email, phone, document }) {
  const ids = saleIdentity(sale);
  return Boolean(
    (email && ids.emails.some((e) => sameEmail(e, email))) ||
      (phone && ids.phones.some((p) => samePhone(p, phone))) ||
      (document && documentMatches(sale, document)),
  );
}

/**
 * The buyer's sales created in the last `days` days, filtered on the server by
 * email or CPF/CNPJ (one of them required), newest first.
 * @returns {Promise<{ sales: object[], total: number, truncated: boolean, from: string, to: string }>}
 */
async function searchSales({ email, document, status, days = DEFAULT_DAYS, now = new Date() }) {
  const span = Math.min(Math.max(Math.round(days) || DEFAULT_DAYS, 1), MAX_DAYS);
  const startDate = new Date(now.getTime() - span * DAY_MS).toISOString();
  const endDate = now.toISOString();
  const sales = [];
  let total = 0;
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const res = await eduzzApi("GET", "/myeduzz/v1/sales", {
      scope: "myeduzz_sales_read",
      query: {
        startDate,
        endDate,
        referenceDate: "createdAt",
        buyerEmail: email ? String(email).trim() : undefined,
        buyerDocument: document ? digits(document) : undefined,
        status,
        page,
        itemsPerPage: PAGE_SIZE,
      },
    });
    const rows = Array.isArray(res?.items) ? res.items : [];
    sales.push(...rows);
    total = Number(res?.totalItems) || sales.length;
    const pages = Number(res?.pages);
    const more = Number.isFinite(pages) ? page < pages : rows.length === PAGE_SIZE;
    if (!more || !rows.length) {
      return { sales: sales.sort(newestFirst), total, truncated: false, from: startDate, to: endDate };
    }
  }
  return { sales: sales.sort(newestFirst), total, truncated: true, from: startDate, to: endDate };
}

/** One sale by its id (the invoice number on the buyer's purchase email). */
async function loadSale(transaction) {
  const id = cleanSaleId(transaction);
  if (!id) {
    throw toolError(
      "BAD_INPUT",
      "Pass the transaction: the Eduzz sale/invoice number from the buyer's purchase email " +
        '(digits only, e.g. "84512377").',
      { details: { field: "transaction" } },
    );
  }
  try {
    return await eduzzApi("GET", `/myeduzz/v1/sales/${encodeURIComponent(id)}`, {
      scope: "myeduzz_sales_read",
    });
  } catch (err) {
    if (err?.status === 404) {
      throw toolError(
        "NOT_FOUND",
        `No Eduzz sale with the number ${id}. Ask the buyer to check the number in their ` +
          "purchase email, or search their purchases by email with eduzz_find_purchases.",
        { details: { field: "transaction" } },
      );
    }
    throw err;
  }
}

const amountOf = (money) =>
  money && Number.isFinite(Number(money.value))
    ? { amount: Number(money.value), currency: money.currency || null }
    : { amount: null, currency: null };

/** Whole days since the sale was paid (null when unpaid). */
function daysSince(iso, now = new Date()) {
  const t = Date.parse(iso || "");
  return Number.isFinite(t) ? Math.floor((now.getTime() - t) / DAY_MS) : null;
}

/** Refund state of a sale, for the agent to explain (the API cannot refund). */
function refundOf(sale, now = new Date()) {
  const r = sale.refund || null;
  const group = statusGroup(sale);
  const refunded = amountOf(r?.value);
  return {
    state:
      group === "refunded"
        ? "refunded"
        : group === "refund_in_progress"
          ? "requested"
          : group === "paid"
            ? "none"
            : "not_applicable",
    type: r?.type || undefined,
    amount: r && refunded.amount !== null ? refunded.amount : undefined,
    currency: r && refunded.amount !== null ? refunded.currency : undefined,
    requestedAt: r?.requestedAt || undefined,
    refundedAt: r?.refundedAt || undefined,
    reason: r?.motive || undefined,
    daysSincePayment: group === "paid" ? daysSince(sale.paidAt, now) : undefined,
  };
}

/** A sale in the few fields a support reply needs (no CPF/CNPJ, phones or address). */
function shapeSale(sale, now = new Date()) {
  const method = sale.payment?.method || null;
  const detail = sale.payment?.detail || null;
  const total = amountOf(sale.total);
  const group = statusGroup(sale);
  return {
    transaction: sale.id,
    createdAt: sale.createdAt || null,
    paidAt: sale.paidAt || null,
    dueDate: group === "awaiting_payment" ? sale.dueDate || null : undefined,
    product: {
      id: sale.product?.id || null,
      name: sale.product?.name || null,
      billing: sale.product?.billingType || null,
    },
    offer: sale.offer?.name || undefined,
    status: sale.status || null,
    statusLabel: STATUS[sale.status]?.label || sale.status || null,
    paymentMethod: method,
    paymentMethodLabel: PAYMENT_DETAIL[detail] || PAYMENT_METHOD[method] || method,
    installments: sale.installments ?? null,
    amount: total.amount,
    currency: total.currency || sale.currency || null,
    paymentLink: group === "awaiting_payment" ? sale.payment?.link || null : undefined,
    subscriptionId: sale.contractId || undefined,
    orderBumpOf:
      sale.orderBump?.has && sale.orderBump.isMainSale === false
        ? String(sale.orderBump.mainSaleId || "") || undefined
        : undefined,
    buyer: { name: buyerOf(sale).name || null, email: buyerOf(sale).email || null },
    refund: refundOf(sale, now),
  };
}

function newestFirst(a, b) {
  return String(b.createdAt || "").localeCompare(String(a.createdAt || ""));
}

module.exports = {
  STATUS,
  PAYMENT_METHOD,
  DEFAULT_DAYS,
  MAX_DAYS,
  cleanSaleId,
  saleIdentity,
  documentMatches,
  saleMatchesBuyer,
  searchSales,
  loadSale,
  statusGroup,
  shapeSale,
  amountOf,
};
