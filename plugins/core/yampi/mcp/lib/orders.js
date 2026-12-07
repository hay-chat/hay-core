/**
 * Shared order helpers: resolve an order by id or number, check the shopper
 * owns it, read payment (Pix / boleto / card) from its transactions, and
 * derive the support summary.
 *
 * Yampi REST (https://docs.yampi.com.br/api-reference/pedidos/pedido/listar-pedidos):
 *   GET /orders?number={n}&include=…          exact number filter (documented)
 *   GET /orders?customer_document={cpf|cnpj}  orders of one CPF/CNPJ (documented)
 *   GET /orders/{id}?include=…                one order
 *   GET /search/orders?q=…                    free-text search (the /orders `q`
 *                                             filter answers 400 and points here)
 *
 * Order status aliases: the API returns them in `status.data.alias` but the
 * docs list only some (`waiting_payment`, `paid`, `cancelled`, `refused` in the
 * webhook payloads; `handling_products` as a transaction status). Anything not
 * in PRE_DISPATCH_STATUSES is treated as "may have left the warehouse", so an
 * unknown status refuses a cancel or address change instead of allowing it.
 */

const { yampiApi, yampiList, unwrap, rel, YampiApiError } = require("./client");
const {
  toolError,
  num,
  money,
  when,
  sortKey,
  phoneOf,
  phoneVariants,
  digits,
} = require("./format");
const { callerIdentity, assertRecordAccess } = require("@hay/plugin-sdk/identity");
const { orderNotFoundError, detectMarketplace } = require("@hay/plugin-sdk/marketplace-orders");

const ORDER_INCLUDES = [
  "items",
  "customer",
  "status",
  "statuses",
  "shipping_address",
  "transactions",
  "labels",
];

/** Statuses under which nothing has left the warehouse (see header note). */
const PRE_DISPATCH_STATUSES = new Set([
  "waiting_payment",
  "authorized",
  "paid",
  "handling_products",
]);

/** Transaction states in which the customer's money is captured or held. */
const MONEY_STATES = new Set(["paid", "authorized"]);

const HOW_TO_REFUND_OTHER =
  "Pix, boleto and deposit payments cannot be refunded through the Yampi API. The merchant " +
  "refunds them from the Yampi admin or the payment gateway's own panel.";

function orderNotFound(ref) {
  return orderNotFoundError(
    ref,
    `Order ${ref} not found. Pass the number the customer sees as order_number, or find ` +
      "their orders with yampi_list_customer_orders (email or CPF).",
  );
}

async function getOrderById(orderId) {
  try {
    const payload = await yampiApi("GET", `/orders/${encodeURIComponent(orderId)}`, {
      query: { include: ORDER_INCLUDES },
      fresh: true,
    });
    const order = unwrap(payload);
    if (!order) throw orderNotFound(orderId);
    return order;
  } catch (err) {
    if (err instanceof YampiApiError && err.status === 404) throw orderNotFound(orderId);
    throw err;
  }
}

/** Resolve one order from `{ order_id, order_number }`; the number must match exactly. */
async function resolveOrder({ order_id: orderId, order_number: orderNumber }) {
  if (orderId && orderNumber)
    throw toolError("BAD_INPUT", "Pass either order_id or order_number, not both.");
  if (orderId) {
    if (!/^\d+$/.test(String(orderId).trim())) {
      throw toolError("BAD_INPUT", `"${orderId}" is not a Yampi order id (digits only).`);
    }
    return getOrderById(String(orderId).trim());
  }
  if (!orderNumber) throw toolError("BAD_INPUT", "Pass order_id or order_number.");

  const wanted = String(orderNumber).replace(/^#/, "").replace(/\s+/g, "").trim();
  if (!/^\d+$/.test(wanted)) {
    // A marketplace reference (Amazon 3-7-7, Shopee, a marketplace name) is not a typo.
    if (detectMarketplace(orderNumber)) {
      throw orderNotFoundError(orderNumber, "Ask for the store's order number instead.");
    }
    throw toolError(
      "BAD_INPUT",
      `"${orderNumber}" is not a Yampi order number (digits only, e.g. 1042).`,
    );
  }
  const { items } = await yampiList(
    "/orders",
    { number: wanted, include: ORDER_INCLUDES, limit: 5 },
    { fresh: true },
  );
  const match = items.find((o) => String(o.number) === wanted);
  if (match) return match;
  throw orderNotFoundError(
    wanted,
    `No order with number #${wanted}. Ask the customer to check the number on their ` +
      "confirmation email, or look their orders up with yampi_list_customer_orders.",
  );
}

/** The emails and phones on an order: what a shopper is matched against. */
function orderContacts(order) {
  const customer = rel(order.customer) || {};
  return { emails: [customer.email], phones: phoneVariants(customer.phone) };
}

/**
 * resolveOrder for a tool call: the order is only handed back to staff, to the
 * verified customer it belongs to, or when the email/phone the shopper gave
 * matches it. Everything a tool reads or changes on one order goes through this.
 */
async function resolveOrderFor(args, extra) {
  const order = await resolveOrder(args);
  assertRecordAccess(callerIdentity(extra), orderContacts(order), args);
  return order;
}

function statusOf(order) {
  const status = rel(order.status) || {};
  return { alias: status.alias || null, name: status.name || null };
}

function transactionsOf(order) {
  const txs = rel(order.transactions, []);
  const list = Array.isArray(txs) ? txs : [txs];
  return list
    .filter(Boolean)
    .slice()
    .sort((a, b) => sortKey(b.created_at).localeCompare(sortKey(a.created_at)));
}

function methodOf(tx, order) {
  const p = rel(tx?.payment) || {};
  const alias = p.alias || order?.payments?.[0]?.alias || null;
  return {
    alias,
    name: p.name || order?.payments?.[0]?.name || null,
    isPix: p.is_pix === true || alias === "pix",
    isBillet: p.is_billet === true || alias === "billet",
    isCard: p.is_credit_card === true || alias === "credit_card",
  };
}

function isCaptured(tx) {
  return !tx.cancelled && (tx.status === "paid" || tx.captured === true);
}

function moneyHeld(tx) {
  return !tx.cancelled && (MONEY_STATES.has(tx.status) || tx.captured === true);
}

const today = () => new Date().toISOString().slice(0, 10);

/** Payment projection: method, Pix / boleto / card details, paid or awaiting. */
function paymentInfo(order, { now = today() } = {}) {
  const txs = transactionsOf(order);
  const tx = txs[0] || null;
  const method = methodOf(tx, order);
  const orderStatus = statusOf(order).alias;
  const isPaid = txs.some(isCaptured) || orderStatus === "paid";
  const awaitingPayment =
    !isPaid &&
    orderStatus !== "cancelled" &&
    (orderStatus === "waiting_payment" || tx?.status === "waiting_payment");

  let billet = null;
  if (method.isBillet && tx) {
    const dueDate = sortKey(tx.billet_date).slice(0, 10) || null;
    billet = {
      url: tx.billet_url || null,
      barcode: tx.billet_barcode || null,
      dueDate,
      overdue: Boolean(awaitingPayment && dueDate && dueDate < now),
    };
  }

  let pix = null;
  if (method.isPix) {
    const data = rel(order.pix) || {};
    const expiresAt = when(data.pix_expiration_date);
    pix = {
      state: isPaid
        ? "paid"
        : awaitingPayment
          ? expiresAt && sortKey(data.pix_expiration_date).slice(0, 10) < now
            ? "expired"
            : "awaiting_payment"
          : orderStatus || tx?.status || null,
      code: data.pix_qr_code || null,
      expiresAt,
    };
  }

  const card =
    method.isCard && tx
      ? {
          lastDigits: tx.truncated_card || null,
          installments: tx.installments ?? null,
          installmentText: tx.buyer_installment_formated || tx.installment_formated || null,
          refusalReason: tx.status === "refused" ? tx.error_message || null : null,
        }
      : null;

  return {
    method: method.alias,
    methodName: method.name,
    transactionStatus: tx?.status || null,
    isPaid,
    awaitingPayment,
    paidAt: when(txs.find(isCaptured)?.captured_at) || null,
    pix,
    billet,
    card,
    transactions: txs.slice(0, 5).map((t) => ({
      id: t.id,
      method: methodOf(t, order).alias,
      status: t.status || null,
      amount: money(t.buyer_amount ?? t.amount),
      cancelled: t.cancelled === true,
      cancelledAt: when(t.cancelled_at),
    })),
  };
}

/** The card transaction that can still be cancelled (refunded / voided) at the gateway. */
function refundableCardTransaction(order) {
  return (
    transactionsOf(order).find(
      (t) => methodOf(t, order).isCard && moneyHeld(t) && t.can_be_cancelled !== false,
    ) || null
  );
}

function moneyInPlay(order) {
  return transactionsOf(order).some(moneyHeld) || statusOf(order).alias === "paid";
}

/**
 * Nothing has left the warehouse: not cancelled or delivered, no tracking code,
 * no shipping label, and a status known to be pre-dispatch.
 */
function dispatchState(order) {
  const { alias } = statusOf(order);
  if (alias === "cancelled") return { preDispatch: false, reason: "the order is cancelled" };
  if (order.delivered) return { preDispatch: false, reason: "it was delivered" };
  if (order.track_code) {
    return { preDispatch: false, reason: `tracking code ${order.track_code} is recorded` };
  }
  if (rel(order.labels, []).length > 0) {
    return { preDispatch: false, reason: "a shipping label was created" };
  }
  if (!PRE_DISPATCH_STATUSES.has(alias)) {
    return { preDispatch: false, reason: `its status is ${alias || "unknown"}` };
  }
  return { preDispatch: true, reason: null };
}

function addressOf(order) {
  const a = rel(order.shipping_address) || (Array.isArray(order.address) ? order.address[0] : null);
  if (!a) return null;
  return {
    receiver: a.receiver ?? null,
    street: a.street ?? null,
    number: a.number != null ? String(a.number) : null,
    complement: a.complement ?? null,
    neighborhood: a.neighborhood ?? null,
    city: a.city ?? null,
    uf: a.uf ?? a.state ?? null,
    zipcode: a.zipcode ?? a.zip_code ?? null,
    reference: a.reference ?? null,
  };
}

function lineItems(order) {
  return rel(order.items, []).map((item) => {
    const sku = rel(item.sku) || {};
    return {
      productId: item.product_id ?? null,
      skuId: item.sku_id ?? null,
      sku: item.item_sku || sku.sku || null,
      name: sku.title || null,
      quantity: num(item.quantity),
      unitPrice: money(item.price),
      isDigital: item.is_digital === true,
      gift: item.gift === true,
    };
  });
}

function summarizeOrder(order) {
  const status = statusOf(order);
  const tx = transactionsOf(order)[0];
  return {
    id: order.id,
    number: order.number,
    status: status.alias,
    statusName: status.name,
    createdAt: when(order.created_at),
    total: money(order.value_total),
    paymentMethod: methodOf(tx, order).alias,
    trackCode: order.track_code || null,
  };
}

function enrichOrder(order, options) {
  const status = statusOf(order);
  const customer = rel(order.customer) || {};
  const payment = paymentInfo(order, options);
  const { preDispatch } = dispatchState(order);
  const pickup = rel(order.pickup_address);
  const cardRefundable = refundableCardTransaction(order) !== null;
  return {
    id: order.id,
    number: order.number,
    status: status.alias,
    statusName: status.name,
    createdAt: when(order.created_at),
    contact: {
      name: customer.name || null,
      email: customer.email || null,
      phone: phoneOf(customer.phone),
    },
    customerId: order.customer_id ?? customer.id ?? null,
    items: lineItems(order),
    totals: {
      products: money(order.value_products),
      discount: money(order.value_discount),
      shipping: money(order.value_shipment),
      total: money(order.buyer_value_total ?? order.value_total),
    },
    payment,
    shipment: {
      service: order.shipment_service || null,
      trackCode: order.track_code || null,
      trackUrl: order.track_url || null,
      delivered: order.delivered === true,
      estimatedDelivery: when(order.date_delivery),
      daysToDeliver: order.days_delivery ?? null,
      isPickup: Boolean(pickup),
    },
    shippingAddress: pickup ? null : addressOf(order),
    statusHistory: rel(order.statuses, [])
      .map((s) => ({ status: s.alias || null, name: s.name || null, at: when(s.created_at) }))
      .slice(0, 10),
    supportSummary: {
      isCancellable: preDispatch,
      addressChangeable: preDispatch && !pickup,
      isPaid: payment.isPaid,
      awaitingPayment: payment.awaitingPayment,
      moneyInPlay: moneyInPlay(order),
      cardRefundable,
      refundNote:
        payment.isPaid && !cardRefundable
          ? HOW_TO_REFUND_OTHER
          : cardRefundable
            ? "The card payment can be refunded in full with yampi_refund_card_payment."
            : null,
    },
  };
}

/** The CPF or CNPJ on an order's customer, digits only. */
function orderDocument(order) {
  const customer = rel(order.customer) || {};
  return digits(customer.cpf || customer.cnpj) || null;
}

module.exports = {
  ORDER_INCLUDES,
  PRE_DISPATCH_STATUSES,
  HOW_TO_REFUND_OTHER,
  getOrderById,
  resolveOrder,
  resolveOrderFor,
  orderContacts,
  orderDocument,
  statusOf,
  transactionsOf,
  methodOf,
  paymentInfo,
  refundableCardTransaction,
  moneyInPlay,
  dispatchState,
  addressOf,
  summarizeOrder,
  enrichOrder,
};
