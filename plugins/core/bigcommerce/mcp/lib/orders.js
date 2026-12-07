/**
 * Shared order helpers: resolve an order by number, check who may open or
 * change it, read its items, shipments and addresses, and derive the support
 * summary.
 *
 * BigCommerce REST (Orders V2,
 * https://docs.bigcommerce.com/developer/api-reference/rest/admin/management/orders/get-orders):
 *   GET /v2/orders/{id}                       one order (the id is the order number shoppers see)
 *   GET /v2/orders/{id}/products              line items
 *   GET /v2/orders/{id}/shipments             shipments with tracking number, carrier and link
 *   GET /v2/orders/{id}/shipping_addresses    delivery addresses (one per consignment)
 *   GET /v3/customers?id:in={id}              the account behind customer_id
 *
 * Order statuses (GET /v2/order_statuses): 0 Incomplete, 1 Pending, 2 Shipped,
 * 3 Partially Shipped, 4 Refunded, 5 Cancelled, 6 Declined, 7 Awaiting Payment,
 * 8 Awaiting Pickup, 9 Awaiting Shipment, 10 Completed, 11 Awaiting Fulfillment,
 * 12 Manual Verification Required, 13 Disputed, 14 Partially Refunded.
 */

const { bcApi, bcListV2, bcListV3, BigCommerceApiError } = require("./client");
const { toolError, num, round2, money, when, clean } = require("./format");
const {
  callerIdentity,
  assertRecordAccess,
  assertOwnsRecord,
  ownsRecord,
  matchIdentity,
  hasIdentity,
} = require("@hay/plugin-sdk/identity");
const { orderNotFoundError, detectMarketplace } = require("@hay/plugin-sdk/marketplace-orders");

const STATUS = Object.freeze({
  INCOMPLETE: 0,
  PENDING: 1,
  SHIPPED: 2,
  PARTIALLY_SHIPPED: 3,
  REFUNDED: 4,
  CANCELLED: 5,
  DECLINED: 6,
  AWAITING_PAYMENT: 7,
  AWAITING_PICKUP: 8,
  AWAITING_SHIPMENT: 9,
  COMPLETED: 10,
  AWAITING_FULFILLMENT: 11,
  MANUAL_VERIFICATION: 12,
  DISPUTED: 13,
  PARTIALLY_REFUNDED: 14,
});

/**
 * Statuses under which nothing has been packed or shipped. Awaiting Shipment
 * (9) means "pulled and packaged", so it is left out: a cancel or a new address
 * then goes to the store team.
 */
const PRE_DISPATCH_STATUSES = new Set([
  STATUS.PENDING,
  STATUS.AWAITING_PAYMENT,
  STATUS.AWAITING_FULFILLMENT,
  STATUS.MANUAL_VERIFICATION,
]);

/** `payment_status` values under which the shopper's money was taken. */
const PAID_PAYMENT_STATUSES = new Set(["captured", "paid", "partially refunded"]);

function orderNotFound(ref) {
  return orderNotFoundError(
    ref,
    `Order ${ref} not found. Ask the customer to check the number on their confirmation email, ` +
      "or find their orders with bigcommerce_list_customer_orders.",
  );
}

/** "#100", " 100 ", "pedido 100" → "100"; refuses anything that is not an order number. */
function parseOrderNumber(raw) {
  const value = String(raw ?? "").trim();
  if (!value) throw toolError("BAD_INPUT", "Pass the order number (e.g. 100).");
  const digitsOnly = value
    .replace(/^(order|pedido|n[oº°.]*)\s*/i, "")
    .replace(/^#/, "")
    .trim();
  if (/^\d{1,12}$/.test(digitsOnly)) return digitsOnly;
  if (detectMarketplace(value)) {
    throw orderNotFoundError(value, "Ask for the store's own order number instead.");
  }
  throw toolError(
    "BAD_INPUT",
    `"${value}" is not a BigCommerce order number (digits only, e.g. 100).`,
  );
}

/** GET /v2/orders/{id}; archived orders count as not found. */
async function getOrder(orderNumber) {
  const id = parseOrderNumber(orderNumber);
  let order;
  try {
    order = await bcApi("GET", `/v2/orders/${id}`);
  } catch (err) {
    if (err instanceof BigCommerceApiError && err.status === 404) throw orderNotFound(`#${id}`);
    throw err;
  }
  if (!order || !order.id || order.is_deleted === true) throw orderNotFound(`#${id}`);
  return order;
}

/** The email and phone on the order's billing address. */
function billingContacts(order) {
  const b = order.billing_address || {};
  return { emails: [b.email].filter(Boolean), phones: [b.phone].filter(Boolean) };
}

/** Billing contacts plus those of the customer account (customer_id 0 is a guest). */
async function orderContacts(order) {
  const contacts = billingContacts(order);
  const customerId = Number(order.customer_id);
  if (!Number.isInteger(customerId) || customerId <= 0) return contacts;
  const { items } = await bcListV3("/v3/customers", { "id:in": customerId });
  const account = items.find((c) => Number(c.id) === customerId);
  if (!account) return contacts;
  return {
    emails: [...contacts.emails, account.email].filter(Boolean),
    phones: [...contacts.phones, account.phone].filter(Boolean),
  };
}

/**
 * Gate for reading one order: staff, the verified customer it belongs to, or
 * a shopper whose email/phone matches it. The account behind the order is only
 * fetched when the billing contacts do not already settle it.
 */
async function assertOrderReadable(order, extra, given = {}) {
  const identity = callerIdentity(extra);
  const billing = billingContacts(order);
  if (ownsRecord(identity, billing)) return;
  if (hasIdentity(given) && matchIdentity(billing, given)) return;
  assertRecordAccess(identity, await orderContacts(order), given);
}

/**
 * First check of every write, before the order is read: a caller nobody
 * verified is refused the same way whether or not the order number exists.
 */
function assertMayChangeOrders(extra) {
  if (callerIdentity(extra).trust === "none") {
    throw toolError(
      "PRECONDITION",
      "Only a verified customer can change their order, and this customer is not verified. " +
        "Do not change anything; hand the conversation to the store team.",
      { details: { reason: "VERIFICATION_REQUIRED" } },
    );
  }
}

/**
 * Gate for changing one order: only staff or the verified customer of record.
 * An email or phone typed in the conversation is never enough for a write.
 */
async function assertOrderOwner(order, extra) {
  const identity = callerIdentity(extra);
  assertMayChangeOrders(extra);
  const billing = billingContacts(order);
  if (ownsRecord(identity, billing)) return;
  assertOwnsRecord(identity, await orderContacts(order));
}

/** Items, shipments and delivery addresses of one order, read in parallel. */
async function orderDetails(order) {
  const [products, shipments, addresses] = await Promise.all([
    bcListV2(`/v2/orders/${order.id}/products`, { limit: 250 }),
    bcListV2(`/v2/orders/${order.id}/shipments`, { limit: 250 }),
    bcListV2(`/v2/orders/${order.id}/shipping_addresses`, { limit: 250 }),
  ]);
  return { products, shipments, addresses };
}

/** The currency the shopper paid in. */
function currencyOf(order) {
  return order.default_currency_code || order.currency_code || null;
}

function paymentState(order) {
  const total = num(order.total_inc_tax);
  const refunded = num(order.refunded_amount);
  const paymentStatus = clean(order.payment_status);
  const isPaid =
    PAID_PAYMENT_STATUSES.has(paymentStatus) ||
    (!paymentStatus &&
      [
        STATUS.SHIPPED,
        STATUS.PARTIALLY_SHIPPED,
        STATUS.AWAITING_PICKUP,
        STATUS.AWAITING_SHIPMENT,
        STATUS.COMPLETED,
        STATUS.AWAITING_FULFILLMENT,
        STATUS.PARTIALLY_REFUNDED,
      ].includes(Number(order.status_id)));
  return {
    paymentStatus,
    isPaid,
    total,
    refunded,
    remaining: round2(Math.max(0, total - refunded)),
  };
}

/**
 * Nothing has been packed or shipped: a pre-dispatch status, no item shipped
 * and no shipment recorded.
 */
function dispatchState(order, shipments = []) {
  const statusId = Number(order.status_id);
  const status = order.status || `status ${statusId}`;
  if (num(order.items_shipped) > 0) {
    return { preDispatch: false, reason: `${num(order.items_shipped)} item(s) already shipped` };
  }
  if (shipments.length > 0) return { preDispatch: false, reason: "a shipment is recorded" };
  if (!PRE_DISPATCH_STATUSES.has(statusId)) {
    return { preDispatch: false, reason: `its status is ${status}` };
  }
  return { preDispatch: true, reason: null };
}

function projectAddress(a) {
  return {
    id: a.id ?? null,
    name: [a.first_name, a.last_name].filter(Boolean).join(" ") || null,
    company: clean(a.company),
    street1: clean(a.street_1),
    street2: clean(a.street_2),
    city: clean(a.city),
    state: clean(a.state),
    zip: clean(a.zip),
    country: clean(a.country),
    countryIso2: clean(a.country_iso2),
    phone: clean(a.phone),
    shippingMethod: clean(a.shipping_method),
  };
}

function projectItem(p, currency) {
  return {
    orderProductId: p.id,
    productId: p.product_id ?? null,
    variantId: p.variant_id ?? null,
    sku: clean(p.sku),
    name: clean(p.name_customer) || clean(p.name),
    options: (p.product_options || [])
      .map((o) => {
        const label = o.display_name_customer || o.display_name;
        const value = o.display_value_customer || o.display_value;
        return label && value ? `${label}: ${value}` : null;
      })
      .filter(Boolean),
    quantity: num(p.quantity),
    quantityShipped: num(p.quantity_shipped),
    quantityRefunded: num(p.quantity_refunded),
    unitPrice: money(p.price_inc_tax, currency),
    total: money(p.total_inc_tax, currency),
  };
}

function projectShipment(s) {
  const provider = s.shipping_provider_display_name || s.tracking_carrier || s.shipping_provider;
  return {
    id: s.id,
    shippedAt: when(s.date_created),
    carrier: typeof provider === "string" && provider ? provider : null,
    method: clean(s.shipping_method),
    trackingNumber: clean(s.tracking_number),
    trackingUrl: clean(s.tracking_link) || clean(s.generated_tracking_link),
    items: (s.items || []).map((i) => ({
      orderProductId: i.order_product_id ?? null,
      quantity: num(i.quantity),
    })),
  };
}

/** One line per order, for lists. */
function summarizeOrder(order) {
  const currency = currencyOf(order);
  return {
    orderNumber: order.id,
    status: order.status || null,
    paymentStatus: clean(order.payment_status),
    createdAt: when(order.date_created),
    total: money(order.total_inc_tax, currency),
    itemCount: num(order.items_total),
    itemsShipped: num(order.items_shipped),
  };
}

/** The full projection get_order returns. No staff notes, IPs or internal ids beyond what tools need. */
function projectOrder(order, { products, shipments, addresses }) {
  const currency = currencyOf(order);
  const payment = paymentState(order);
  const { preDispatch, reason } = dispatchState(order, shipments);
  const billing = order.billing_address || {};
  const projectedShipments = shipments.map(projectShipment);
  const isPickup = Number(order.status_id) === STATUS.AWAITING_PICKUP;
  return {
    orderNumber: order.id,
    status: order.status || null,
    statusId: Number(order.status_id),
    createdAt: when(order.date_created),
    shippedAt: when(order.date_shipped),
    customer: {
      name: [billing.first_name, billing.last_name].filter(Boolean).join(" ") || null,
      email: clean(billing.email),
      isGuest: !(Number(order.customer_id) > 0),
    },
    payment: {
      method: clean(order.payment_method),
      status: payment.paymentStatus,
      isPaid: payment.isPaid,
    },
    items: products.map((p) => projectItem(p, currency)),
    totals: {
      subtotal: money(order.subtotal_inc_tax, currency),
      shipping: money(order.shipping_cost_inc_tax, currency),
      discount: money(num(order.discount_amount) + num(order.coupon_discount), currency),
      tax: money(order.total_tax, currency),
      total: money(order.total_inc_tax, currency),
      refunded: money(payment.refunded, currency),
    },
    shipments: projectedShipments,
    shippingAddresses: addresses.map(projectAddress),
    supportSummary: {
      hasShipped: num(order.items_shipped) > 0 || shipments.length > 0,
      tracking: projectedShipments
        .filter((s) => s.trackingNumber || s.trackingUrl)
        .map((s) => ({ carrier: s.carrier, number: s.trackingNumber, url: s.trackingUrl })),
      isCancellable: preDispatch && Number(order.status_id) !== STATUS.CANCELLED,
      addressChangeable: preDispatch && !isPickup && addresses.length > 0,
      notChangeableBecause: preDispatch ? null : reason,
      isPaid: payment.isPaid,
      refundableAmount: money(payment.isPaid ? payment.remaining : 0, currency),
      next: payment.isPaid
        ? "Refunds go through bigcommerce_calculate_refund, then bigcommerce_create_refund."
        : null,
    },
  };
}

module.exports = {
  STATUS,
  PRE_DISPATCH_STATUSES,
  parseOrderNumber,
  getOrder,
  billingContacts,
  orderContacts,
  assertOrderReadable,
  assertMayChangeOrders,
  assertOrderOwner,
  orderDetails,
  currencyOf,
  paymentState,
  dispatchState,
  projectAddress,
  projectOrder,
  summarizeOrder,
};
