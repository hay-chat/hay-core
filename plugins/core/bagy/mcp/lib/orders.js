/**
 * Order reading and shaping shared by the order and customer tools.
 *
 * Docs: https://developers.bagy.com.br/#dados-completo-do-pedido-get
 *
 * The order `id` IS the number the shopper sees ("Pedido 1167"), so
 * there is no separate number search: GET /orders/{id}/complete returns the
 * order with its customer, items, payments and status in one call.
 *
 * Status names are the merchant's own ("A ENVIAR", "ENVIADO", "CANCELADO",
 * custom ones…); `OrderStatus.type` is "open" or "closed". Dispatch is read
 * from the shipping fields (tracking code, shipping date, delivered flag),
 * not from the status name alone.
 */

const {
  callerIdentity,
  assertRecordAccess,
  assertOwnsRecord,
  digits,
} = require("@hay/plugin-sdk/identity");
const { orderNotFoundError, detectMarketplace } = require("@hay/plugin-sdk/marketplace-orders");
const { bagyApi, BagyApiError } = require("./client");
const { toolError, money, flag, text, date, fold } = require("./format");

const CANCELLED_NAME = /cancel/;
const SHIPPED_NAME = /(enviad|entregue|despachad|transito|transporte|saiu para entrega)/;

/** "1167", "#1167", "pedido 1167" → "1167". Throws BAD_INPUT otherwise. */
function orderNumberFrom(raw) {
  const value = String(raw ?? "").trim();
  if (!value) throw toolError("BAD_INPUT", "Pass order_number (the number the customer sees).");
  const match = /^(?:pedido|order|n[ºo°.]?)?\s*#?\s*(\d+)$/i.exec(value);
  if (match) return match[1];
  if (detectMarketplace(value)) {
    throw orderNotFoundError(value, "Ask for the store's order number instead.");
  }
  throw toolError(
    "BAD_INPUT",
    `"${value}" is not a Bagy order number (digits only, e.g. 1167). Ask the customer for the ` +
      "number on their confirmation email, or look them up with bagy_find_customer.",
  );
}

/** GET /orders/{id}/complete → the Order object. 404 → NOT_FOUND with a next step. */
async function getOrder(orderNumber) {
  const id = orderNumberFrom(orderNumber);
  try {
    const data = await bagyApi("GET", `/orders/${id}/complete`);
    if (!data?.Order) throw toolError("NOT_FOUND", `Order #${id} was not found.`);
    return data.Order;
  } catch (err) {
    if (err instanceof BagyApiError && err.status === 404) {
      throw orderNotFoundError(
        id,
        `No order #${id} in this store. Ask the customer to check the number on their ` +
          "confirmation email, or find their orders with bagy_find_customer (email or CPF).",
      );
    }
    throw err;
  }
}

/** Emails and phones on an order, for the shopper identity check. */
function orderContacts(order) {
  const customer = order.Customer || {};
  return {
    emails: [customer.email],
    phones: [customer.phone, customer.cellphone],
  };
}

/** A usable CPF (11 digits) or CNPJ (14 digits); placeholders like 000… are not. */
function documentKey(value) {
  const d = digits(value);
  if (d.length !== 11 && d.length !== 14) return null;
  if (/^(\d)\1+$/.test(d)) return null;
  return d;
}

/** The CPF/CNPJ numbers on the order's customer. */
function orderDocuments(order) {
  const customer = order.Customer || {};
  return [customer.cpf, customer.cnpj].map(documentKey).filter(Boolean);
}

/**
 * A CPF/CNPJ is printed on invoices and boletos, so it never opens an order on
 * its own; when the caller gives one it must match as well. Staff skip it.
 */
function assertDocumentMatches(order, args, identity) {
  if (identity.trust === "staff" || !args.cpf) return;
  const given = documentKey(args.cpf);
  if (!given || !orderDocuments(order).includes(given)) {
    throw toolError(
      "PRECONDITION",
      "The CPF/CNPJ given does not match this order. Nothing about the order can be shared " +
        "or changed; do not reveal or hint at any document, email, phone, name or address on " +
        "the order. Ask the customer to confirm the CPF used at checkout, or hand off to the team.",
      { details: { reason: "IDENTITY_MISMATCH" } },
    );
  }
}

/**
 * Fetch the order for a read and refuse unless the caller may see it: staff,
 * the verified customer it belongs to, or a shopper whose email/phone matches
 * it (see @hay/plugin-sdk/identity). A CPF/CNPJ is checked in addition.
 */
async function getOrderFor(args, extra) {
  const order = await getOrder(args.order_number);
  const identity = callerIdentity(extra);
  assertRecordAccess(identity, orderContacts(order), args);
  assertDocumentMatches(order, args, identity);
  return order;
}

/**
 * Fetch the order for a change. Stricter than a read: only staff or the
 * verified customer of record pass. An email/phone typed by a caller nobody
 * verified opens the order for reading, never for changing it.
 */
async function getOrderForChange(args, extra) {
  const identity = callerIdentity(extra);
  if (identity.trust !== "staff" && identity.trust !== "verified") {
    throw toolError(
      "PRECONDITION",
      "Only a verified customer (or the store team) can change an order. Tell the customer " +
        "the team will handle it and hand the conversation over; do not cancel on a typed " +
        "email, phone or CPF.",
      { details: { reason: "VERIFICATION_REQUIRED" } },
    );
  }
  const order = await getOrder(args.order_number);
  assertOwnsRecord(identity, orderContacts(order));
  assertDocumentMatches(order, args, identity);
  return order;
}

function statusOf(order) {
  const status = order.OrderStatus || {};
  return {
    name: text(status.status) || text(order.status),
    type: text(status.type),
  };
}

const isCancelled = (order) => CANCELLED_NAME.test(fold(statusOf(order).name));

/** Shipping facts, from the fields Bagy fills when the order leaves. */
function shippingOf(order) {
  const trackingCode = text(order.sending_code);
  return {
    carrier: text(order.shipment),
    integrator: text(order.shipment_integrator),
    cost: money(order.shipment_value),
    trackingCode,
    trackingUrl: text(order.tracking_url),
    shippedOn: date(order.shipment_date) || date(order.sending_date),
    estimatedDelivery: date(order.estimated_delivery_date),
    deliveryDays: text(order.delivery_time),
    delivered: flag(order.delivered) || date(order.delivery_date) !== null,
    deliveredOn: date(order.delivery_date),
  };
}

/** Why the order counts as dispatched, or null while it is still in the store. */
function dispatchReason(order) {
  const shipping = shippingOf(order);
  if (shipping.delivered) return "it was delivered";
  if (shipping.trackingCode) return `it has tracking code ${shipping.trackingCode}`;
  if (shipping.shippedOn) return `it was shipped on ${shipping.shippedOn}`;
  if (SHIPPED_NAME.test(fold(statusOf(order).name))) {
    return `its status is "${statusOf(order).name}"`;
  }
  return null;
}

function paymentOf(order) {
  const paid = flag(order.has_payment) || date(order.payment_date) !== null;
  const unpaidLink = !paid && !isCancelled(order) ? text(order.urls?.payment) : null;
  return {
    method: text(order.payment_method) || text(order.payment_form),
    type: text(order.payment_method_type),
    installments: Number(order.installment) || null,
    paid,
    paidOn: paid ? date(order.payment_date) : null,
    payments: (order.Payment || [])
      .map((row) => row?.Payment)
      .filter(Boolean)
      .map((p) => ({ method: text(p.method), value: money(p.value), date: date(p.date) })),
    // Bagy's own checkout page for this order: lets the shopper pay an unpaid order.
    paymentUrl: unpaidLink,
  };
}

function itemsOf(order) {
  return (order.ProductsSold || [])
    .map((row) => row?.ProductsSold)
    .filter(Boolean)
    .map((item) => ({
      productId: text(item.product_id),
      variantId: text(item.variant_id) === "0" ? null : text(item.variant_id),
      name: text(item.original_name) || text(item.name),
      variant: text(item.text_variant),
      reference: text(item.reference),
      quantity: Number(item.quantity) || 0,
      price: money(item.price),
    }));
}

/**
 * The delivery address. GET /orders/{id}/complete carries no address of the
 * order's own (Bagy docs, #dados-completo-do-pedido-get: only `billing_address`,
 * `PickupLocation` and the customer's `CustomerAddresses`), so this is the
 * customer's address flagged `type_delivery`, else their first one.
 */
function deliveryAddressOf(order) {
  const addresses = (order.Customer?.CustomerAddresses || [])
    .map((row) => row?.CustomerAddress)
    .filter(Boolean);
  const a = addresses.find((x) => flag(x.type_delivery)) || addresses[0];
  if (!a) return null;
  return {
    recipient: text(a.recipient),
    street: text(a.address),
    number: text(a.number),
    complement: text(a.complement),
    neighborhood: text(a.neighborhood),
    city: text(a.city),
    state: text(a.state),
    zipCode: text(a.zip_code),
  };
}

/** Compact row for order lists (no personal data beyond the order itself). */
function summarizeOrder(order) {
  const status = statusOf(order);
  return {
    orderNumber: text(order.id),
    date: date(order.date),
    status: status.name,
    total: money(order.total),
    paymentMethod: text(order.payment_method) || text(order.payment_form),
    carrier: text(order.shipment),
    trackingCode: text(order.sending_code),
  };
}

/** Everything a support reply needs about one order, plus what can be done with it. */
function describeOrder(order) {
  const status = statusOf(order);
  const shipping = shippingOf(order);
  const payment = paymentOf(order);
  const cancelled = isCancelled(order);
  const dispatched = dispatchReason(order);
  return {
    orderNumber: text(order.id),
    date: date(order.date),
    time: text(order.hour),
    status: status.name,
    statusType: status.type,
    totals: {
      items: money(order.partial_total),
      shipping: money(order.shipment_value),
      discount: money(order.discount),
      fees: money(order.taxes),
      interest: money(order.interest),
      total: money(order.total),
      coupon: text(order.discount_coupon),
      currency: "BRL",
    },
    items: itemsOf(order),
    payment,
    shipping: { ...shipping, address: deliveryAddressOf(order) },
    customer: order.Customer
      ? { name: text(order.Customer.name), email: text(order.Customer.email) }
      : null,
    customerNote: text(order.customer_note),
    supportSummary: {
      isCancelled: cancelled,
      isClosed: status.type === "closed",
      isDispatched: dispatched !== null,
      dispatchReason: dispatched,
      isDelivered: shipping.delivered,
      isPaid: payment.paid,
      awaitingPayment: !payment.paid && !cancelled,
      isCancellable: !cancelled && status.type !== "closed" && dispatched === null,
    },
  };
}

module.exports = {
  orderNumberFrom,
  getOrder,
  getOrderFor,
  getOrderForChange,
  orderContacts,
  orderDocuments,
  statusOf,
  isCancelled,
  shippingOf,
  dispatchReason,
  paymentOf,
  summarizeOrder,
  describeOrder,
};
