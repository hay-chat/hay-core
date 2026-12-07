/**
 * Orders and deliveries as a support reply needs them.
 *
 * A Magalu order is split into deliveries (packages): shipping dates,
 * tracking, invoices and returns live on each delivery, not on the order.
 *
 * Who may open an order: unlike Mercado Livre, Magalu gives the seller the
 * buyer's email and phones on the order (`customer`, and the recipient on
 * each delivery), so the usual `@hay/plugin-sdk/identity` check works: the
 * seller's team (staff), the customer core verified (matching email/phone),
 * or a shopper who gives the email/phone on the order. Errors never echo
 * anything from the order.
 *
 *   GET /seller/v1/orders/{code}
 *   GET /seller/v1/deliveries/{id}
 *   GET /seller/v1/deliveries/{id}/histories
 *
 * @see https://developers.magalu.com/docs/apis/orders/ref/seller-v-1-get-order-by-id
 * @see https://developers.magalu.com/docs/apis/orders/ref/seller-v-1-get-deliveries
 * @see https://developers.magalu.com/docs/apis/orders/ref/seller-v-1-get-deliveries-histories
 * @see https://developers.magalu.com/docs/apis/faq/pedidos
 */

const { callerIdentity, assertRecordAccess } = require("@hay/plugin-sdk/identity");
const { detectMarketplace } = require("@hay/plugin-sdk/marketplace-orders");
const { magaluApi, isMissing } = require("./client");
const { toolError, money, compact } = require("./format");

const ORDER_CODE_HINT =
  "The order number the buyer sees in Meus pedidos on Magalu, e.g. 1234567890123. A leading " +
  '"LU" is ignored.';
const EMAIL_HINT =
  "Email the customer used on the Magalu order. Needed unless your own team is asking or the " +
  "customer is already verified.";
const PHONE_HINT = "Phone the customer used on the Magalu order, instead of the email.";

const ORDER_STATUS = {
  new: "created, waiting for payment approval",
  approved: "payment approved",
  cancelled: "cancelled (every delivery cancelled)",
  finished: "finished (some deliveries may have been cancelled)",
};

const DELIVERY_STATUS = {
  new: "new, waiting for payment approval",
  approved: "payment approved, being prepared",
  invoiced: "invoice issued, about to ship",
  shipped: "shipped, on its way",
  delivered: "delivered",
  cancelled: "cancelled",
  frozen: "on hold at Magalu",
};

/**
 * The order code from what someone typed ("#LU-1234567890", "pedido 1234 5678"),
 * or null. Magalu dropped the "LU" prefix from order codes.
 */
function orderCode(ref) {
  const raw = String(ref ?? "").trim();
  const cleaned = raw
    .replace(/^(pedido|order)\b[\s:]*/i, "")
    .replace(/^n[ºo°.]+\s*/i, "")
    .replace(/^#/, "")
    .replace(/^LU[\s-]*/i, "")
    .replace(/[\s.]/g, "");
  const digits = cleaned.replace(/\D/g, "").length;
  return /^[A-Za-z0-9-]{4,40}$/.test(cleaned) && digits >= 4 ? cleaned : null;
}

function orderNotFound(ref) {
  const other = detectMarketplace(ref);
  if (other && other.id !== "magalu") {
    return toolError(
      "NOT_FOUND",
      `${ref} ${other.matchedBy === "id_pattern" ? "looks like" : "mentions"} a ${other.label} ` +
        `order, not a Magalu one. ${other.afterSale}`,
      { details: { marketplace: other.id } },
    );
  }
  return toolError(
    "NOT_FOUND",
    `No order ${ref} on the connected Magalu store. Ask the customer to copy the number from ` +
      "Meus pedidos in the Magalu app or site. If they bought on the store's own website or " +
      "another marketplace, use that platform's order tools instead.",
  );
}

/** Fetch an order by the number the buyer gave. Throws BAD_INPUT / NOT_FOUND. */
async function resolveOrder(ref) {
  const other = detectMarketplace(ref);
  if (other && other.id !== "magalu") throw orderNotFound(ref);
  const code = orderCode(ref);
  if (!code) {
    throw toolError(
      "BAD_INPUT",
      `"${ref}" is not a Magalu order number. Ask the customer for the number shown in Meus pedidos.`,
    );
  }
  try {
    return await magaluApi("GET", `/seller/v1/orders/${encodeURIComponent(code)}`);
  } catch (err) {
    if (isMissing(err)) throw orderNotFound(ref);
    throw err;
  }
}

const phoneText = (p) =>
  p && typeof p === "object"
    ? `${p.country_code || ""}${p.area_code || ""}${p.number || ""}`
    : p
      ? String(p)
      : "";

/** Emails and phones on the order: the buyer and each delivery's recipient. */
function identityOf(order) {
  const people = [
    order?.customer,
    ...(order?.deliveries || []).map((d) => d?.shipping?.recipient),
  ].filter(Boolean);
  return {
    emails: people.map((p) => p.email).filter(Boolean),
    phones: people.flatMap((p) => (p.phones || []).map(phoneText)).filter(Boolean),
  };
}

/**
 * Throws PRECONDITION unless the caller may open this order (see the file
 * header). `given` is what the shopper typed.
 */
function assertOrderAccess(extra, order, given) {
  assertRecordAccess(callerIdentity(extra), identityOf(order), given);
}

const amountOf = (a) => (a ? money(a.total, a.normalizer, a.currency) : null);

function itemBrief(item) {
  return compact({
    name: item?.info?.name,
    sku: item?.info?.sku,
    quantity: item?.quantity,
    unitPrice: item?.unit_price
      ? money(item.unit_price.value, item.unit_price.normalizer, item.unit_price.currency)
      : null,
  });
}

/** A day (YYYY-MM-DD) is in the past in Brazil time. */
function dayHasPassed(day, now = Date.now()) {
  if (!day) return false;
  const end = new Date(`${String(day).slice(0, 10)}T23:59:59-03:00`).getTime();
  return Number.isFinite(end) && now > end;
}

/** One delivery (package) without any address or recipient data. */
function deliveryBrief(delivery) {
  const shipping = delivery?.shipping || {};
  const status = delivery?.status;
  return compact({
    id: delivery?.id,
    code: delivery?.code,
    status,
    statusText: DELIVERY_STATUS[status] || status,
    items: (delivery?.items || []).map(itemBrief),
    total: amountOf(delivery?.amounts),
    carrier: shipping.provider?.name || shipping.provider?.description || null,
    trackingUrl: delivery?.tracking_url || shipping.tracking_url || null,
    shipBy: shipping.handling_time?.limit_date || null,
    deliverBy: shipping.deadline?.limit_date || null,
    postedAt: shipping.posting_date || null,
    shippedAt: delivery?.shipped_at || null,
    deliveredAt: delivery?.delivered_at || null,
    cancelledAt: delivery?.cancelled_at || null,
    returns: (delivery?.returns || []).map((r) =>
      compact({
        protocol: r.protocol,
        status: r.status,
        reason: r.reason,
        trackingUrl: r.tracking_url,
        date: r.date,
      }),
    ),
  });
}

function paymentBrief(p) {
  return compact({
    method: p.description || p.method,
    type: p.type,
    brand: p.brand,
    installments: p.installments,
    amount: money(p.amount, p.normalizer, p.currency),
  });
}

/** The order in the shape a reply needs: no customer document, birth date or address. */
function summarizeOrder(order) {
  return compact({
    code: order.code,
    status: order.status,
    statusText: ORDER_STATUS[order.status] || order.status,
    purchasedAt: order.purchased_at || order.created_at,
    approvedAt: order.approved_at,
    total: amountOf(order.amounts),
    freight: amountOf(order.amounts?.freight),
    discount: Number(order.amounts?.discount?.total) > 0 ? amountOf(order.amounts.discount) : null,
    payments: (order.payments || []).map(paymentBrief),
    deliveries: (order.deliveries || []).map(deliveryBrief),
  });
}

const OPEN_DELIVERY = (d) => !["delivered", "cancelled"].includes(d?.status);

function supportSummary(order, openTickets) {
  const deliveries = order.deliveries || [];
  const late = deliveries.filter(
    (d) => OPEN_DELIVERY(d) && dayHasPassed(d?.shipping?.deadline?.limit_date),
  );
  return compact({
    isPaid: ["approved", "finished"].includes(order.status),
    isCancelled: order.status === "cancelled",
    allDelivered: deliveries.length ? deliveries.every((d) => d?.status === "delivered") : null,
    pastDeliveryDeadline: deliveries.length ? late.length > 0 : null,
    openTickets,
  });
}

module.exports = {
  ORDER_CODE_HINT,
  EMAIL_HINT,
  PHONE_HINT,
  ORDER_STATUS,
  DELIVERY_STATUS,
  orderCode,
  resolveOrder,
  orderNotFound,
  identityOf,
  assertOrderAccess,
  deliveryBrief,
  summarizeOrder,
  supportSummary,
  dayHasPassed,
  OPEN_DELIVERY,
};
