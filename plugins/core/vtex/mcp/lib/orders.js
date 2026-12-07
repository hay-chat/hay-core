/**
 * Shared order helpers: resolve an order from what the customer typed, check
 * the caller may see it, and shape it for a support conversation.
 *
 * VTEX OMS (https://developers.vtex.com/docs/api-reference/orders-api):
 *   GET /api/oms/pvt/orders/{orderId}           also `seq{sequence}`   (OMS › View order)
 *   GET /api/oms/pvt/orders/order-group/{group} one purchase, split    (OMS › View order)
 *   GET /api/oms/pvt/orders?q=…                 fulltext: order id, client email,
 *                                               document or name       (OMS › List Orders)
 * Amounts are integers in cents. Invoices and tracking live in
 * packageAttachment.packages (type Output = sale, Input = return).
 */

const { staleTracking, stalestShipment } = require("@hay/plugin-sdk/stale-tracking");
const { orderNotFoundError } = require("@hay/plugin-sdk/marketplace-orders");
const { toolError, isToolError } = require("@hay/plugin-sdk/tool-errors");
const { callerIdentity, assertRecordAccess, sameEmail } = require("@hay/plugin-sdk/identity");
const { vtexApi } = require("./client");
const { money, digits, text } = require("./format");
const { searchProfiles, profileContacts, isAliasEmail } = require("./customers");

/**
 * Plain meanings of VTEX order statuses, for the agent. Unknown statuses pass
 * through unlabelled. Source: VTEX order flow (help.vtex.com, "Order flow and
 * status") and the OMS f_status filter values.
 */
const STATUS_LABELS = {
  "order-created": "Order received",
  "order-completed": "Order received",
  "on-order-completed": "Order received",
  "waiting-for-sellers-confirmation": "Waiting for the seller to confirm",
  "payment-pending": "Waiting for payment",
  "waiting-for-order-authorization": "Waiting for order approval",
  "approve-payment": "Payment being approved",
  "payment-approved": "Payment approved",
  "payment-denied": "Payment denied",
  "request-cancel": "Cancellation requested",
  "cancellation-requested": "Cancellation requested",
  "waiting-for-seller-decision": "Cancellation requested, waiting for the seller's decision",
  "window-to-cancel": "Inside the cancellation window",
  "authorize-fulfillment": "Waiting for fulfilment approval",
  "ready-for-handling": "Ready to be prepared",
  "start-handling": "Being prepared",
  handling: "Being prepared",
  invoice: "Being invoiced",
  invoiced: "Invoiced (shipped or ready to ship)",
  "invoice-after-cancellation-deny": "Invoiced after the cancellation was declined",
  cancel: "Being cancelled",
  canceling: "Being cancelled",
  canceled: "Cancelled",
};

const CANCELLED_STATUSES = new Set(["canceled", "cancel", "canceling"]);
const CANCEL_REQUESTED_STATUSES = new Set([
  "request-cancel",
  "cancellation-requested",
  "waiting-for-seller-decision",
]);
const INVOICED_STATUSES = new Set(["invoice", "invoiced", "invoice-after-cancellation-deny"]);

const statusLabel = (status) => STATUS_LABELS[status] ?? null;

const NOT_FOUND_HINT =
  "Ask the customer to check the order number on their confirmation email (it looks like " +
  "1234567890123-01), or find their orders by email or CPF with vtex_list_customer_orders.";

/** "#1234567890123-01 " → "1234567890123-01"; a short number is the order's sequence. */
function orderPathId(ref) {
  const raw = String(ref ?? "")
    .trim()
    .replace(/^#/, "")
    .replace(/\s+/g, "");
  if (!raw) throw toolError("BAD_INPUT", "Pass the order number the customer gave you.");
  return /^\d{1,9}$/.test(raw) ? { raw, id: `seq${raw}` } : { raw, id: raw };
}

const isNotFound = (err) => isToolError(err) && err.code === "NOT_FOUND";

/**
 * Resolve one order. Returns `{ order }`, or `{ matches }` when the number is
 * an order group (one checkout) that VTEX split into several orders.
 */
async function resolveOrder(ref) {
  const { raw, id } = orderPathId(ref);
  try {
    return { order: await vtexApi("GET", `/api/oms/pvt/orders/${encodeURIComponent(id)}`) };
  } catch (err) {
    if (!isNotFound(err)) throw err;
  }
  // Customers sometimes quote the checkout number without the "-01" suffix.
  if (/^\d{10,}$/.test(raw)) {
    let group = null;
    try {
      group = await vtexApi("GET", `/api/oms/pvt/orders/order-group/${encodeURIComponent(raw)}`);
    } catch (err) {
      if (!isNotFound(err)) throw err;
    }
    const orders = Array.isArray(group) ? group : [];
    if (orders.length === 1) {
      return {
        order: await vtexApi("GET", `/api/oms/pvt/orders/${encodeURIComponent(orders[0].orderId)}`),
      };
    }
    if (orders.length > 1) {
      return {
        matches: orders.map((o) => ({
          orderId: o.orderId,
          status: o.status,
          statusLabel: statusLabel(o.status),
        })),
      };
    }
  }
  throw orderNotFoundError(raw, `No order ${raw} in this VTEX store. ${NOT_FOUND_HINT}`);
}

/**
 * The order's emails and phones. VTEX usually replaces the buyer's email in
 * the order with a Conversation Tracker alias; the real one is on their CL
 * profile (userId = clientProfileData.userProfileId).
 */
async function orderContacts(order) {
  const profile = order?.clientProfileData || {};
  const emails = [profile.email].filter(Boolean);
  const phones = [profile.phone].filter(Boolean);
  if ((!profile.email || isAliasEmail(profile.email)) && profile.userProfileId) {
    try {
      const [cl] = await searchProfiles({ userId: profile.userProfileId }, { limit: 1 });
      const extra = profileContacts(cl);
      emails.push(...extra.emails);
      phones.push(...extra.phones);
    } catch (err) {
      // No Master Data permission or an outage: match on the order data alone.
      console.error(`[vtex] CL lookup for order contacts failed: ${err.message}`);
    }
  }
  return { emails, phones };
}

/**
 * Gate before an order is shown or changed. Staff see any order; a verified
 * customer sees their own; anyone else must give the email or phone on the
 * order. A CPF/CNPJ is printed on invoices and boletos, so it never proves
 * ownership on its own: when given it must also match, after the email/phone
 * did. Never echoes anything from the order in a refusal.
 * @param {object} order
 * @param {object} extra - MCP handler extra (carries the verified customer)
 * @param {{ email?: string, phone?: string, document?: string }} given
 */
async function assertOrderAccess(order, extra, given = {}) {
  const identity = callerIdentity(extra);
  if (identity.trust === "staff") return;
  const contacts = await orderContacts(order);
  assertRecordAccess(identity, contacts, { email: given.email, phone: given.phone });
  const document = digits(given.document);
  if (document && document !== digits(order?.clientProfileData?.document)) {
    throw toolError(
      "PRECONDITION",
      "The CPF/CNPJ given does not match this order. Nothing about the order can be shared " +
        "or changed; do not reveal or hint at any detail on the order. Ask the customer to " +
        "confirm the CPF used at checkout, or hand off to the team.",
      { details: { reason: "IDENTITY_MISMATCH" } },
    );
  }
}

/**
 * Keep only the list rows whose order belongs to the customer searched for.
 * The OMS fulltext `q` also matches names and partial values, and list rows
 * carry no email or document, so each order is opened and checked: its
 * email, its CPF/CNPJ (document searches) or its CL profile id.
 * @param {object[]} rows - raw rows of GET /api/oms/pvt/orders
 * @param {{ email?: string, document?: string, userIds: string[] }} owner
 */
async function ownedRows(rows, owner) {
  const userIds = new Set(owner.userIds.filter(Boolean));
  const keep = await Promise.all(
    rows.map(async (row) => {
      let order;
      try {
        order = await vtexApi("GET", `/api/oms/pvt/orders/${encodeURIComponent(row.orderId)}`);
      } catch (err) {
        if (isNotFound(err)) return false;
        throw err;
      }
      const profile = order?.clientProfileData || {};
      if (profile.userProfileId && userIds.has(profile.userProfileId)) return true;
      if (owner.email && sameEmail(profile.email, owner.email)) return true;
      return Boolean(owner.document) && digits(profile.document) === owner.document;
    }),
  );
  return rows.filter((_, i) => keep[i]);
}

/** Latest carrier event of a package (courierStatus.data), or null. */
function lastEventOf(pkg) {
  const events = pkg?.courierStatus?.data || [];
  let latest = null;
  for (const e of events) {
    const at = e.lastChange || e.createDate || null;
    if (!latest || (at && (!latest.at || at > latest.at))) {
      latest = {
        at,
        description: text(e.description),
        city: text(e.city),
        state: text(e.state),
      };
    }
  }
  return latest;
}

function isReturnPackage(pkg) {
  return String(pkg?.type || "").toLowerCase() === "input";
}

/** Sale invoices with their tracking, plus return invoices, from packageAttachment. */
function packagesOf(order, { now = Date.now() } = {}) {
  const currency = order?.storePreferencesData?.currencyCode;
  const all = order?.packageAttachment?.packages || [];
  const cancelled = CANCELLED_STATUSES.has(order?.status);
  const shipments = all
    .filter((p) => !isReturnPackage(p))
    .map((p) => {
      const lastEvent = lastEventOf(p);
      const delivered = Boolean(p.courierStatus?.finished);
      const deliveredAt = p.courierStatus?.deliveredDate || null;
      const stale = cancelled
        ? null
        : staleTracking({
            shippedAt: p.issuanceDate || null,
            lastEventAt: lastEvent?.at ?? null,
            deliveredAt: delivered ? deliveredAt || p.issuanceDate || "delivered" : null,
            now,
          });
      return {
        invoiceNumber: text(p.invoiceNumber),
        invoiceValue: money(p.invoiceValue, currency),
        invoicedAt: p.issuanceDate || null,
        invoiceUrl: text(p.invoiceUrl),
        invoiceKey: text(p.invoiceKey),
        carrier: text(p.courier),
        trackingNumber: text(p.trackingNumber),
        trackingUrl: text(p.trackingUrl),
        delivered,
        deliveredAt,
        lastEvent,
        stale,
      };
    });
  const returns = all.filter(isReturnPackage).map((p) => ({
    invoiceNumber: text(p.invoiceNumber),
    value: money(p.invoiceValue, currency),
    issuedAt: p.issuanceDate || null,
    refund: money(p.restitutions?.Refund?.value, currency),
  }));
  return { shipments, returns };
}

/** Delivery promise from logisticsInfo (one row per item). */
function deliveryOf(order) {
  const rows = order?.shippingData?.logisticsInfo || [];
  const dates = rows.map((r) => r.shippingEstimateDate).filter(Boolean);
  const first = rows[0] || {};
  const address = order?.shippingData?.address || {};
  return {
    method: text(first.selectedSla),
    carrier: text(first.deliveryCompany),
    channel: text(first.selectedDeliveryChannel),
    estimate: text(first.shippingEstimate),
    estimatedBy: dates.length ? dates.sort().at(-1) : null,
    isPickup:
      address.addressType === "pickup" || first.selectedDeliveryChannel === "pickup-in-point",
  };
}

function addressOf(order) {
  const a = order?.shippingData?.address;
  if (!a) return null;
  return {
    receiverName: text(a.receiverName),
    street: text(a.street),
    number: text(a.number),
    complement: text(a.complement),
    neighborhood: text(a.neighborhood),
    city: text(a.city),
    state: text(a.state),
    postalCode: text(a.postalCode),
    country: text(a.country),
  };
}

function paymentsOf(order) {
  const currency = order?.storePreferencesData?.currencyCode;
  const out = [];
  for (const t of order?.paymentData?.transactions || []) {
    for (const p of t.payments || []) {
      out.push({
        method: text(p.paymentSystemName),
        group: text(p.group),
        amount: money(p.value, currency),
        installments: p.installments ?? null,
        cardLastDigits: text(p.lastDigits),
        // Bank slip (boleto) or Pix link the customer can pay with, when there is one.
        paymentUrl: text(p.url),
      });
    }
  }
  return out;
}

/** Why the order cannot be cancelled, or null. */
function cancelBlocker(order, shipments) {
  const status = order?.status;
  if (CANCELLED_STATUSES.has(status)) return "ALREADY_CANCELLED";
  if (CANCEL_REQUESTED_STATUSES.has(status)) return "CANCELLATION_ALREADY_REQUESTED";
  if (INVOICED_STATUSES.has(status) || shipments.length > 0) return "INVOICED";
  if (status === "incomplete") return "INCOMPLETE_ORDER";
  return null;
}

function supportSummary(order, { shipments, returns }) {
  const blocker = cancelBlocker(order, shipments);
  const tracking =
    stalestShipment(shipments.map((s) => s.stale)) ||
    staleTracking({ shippedAt: null, lastEventAt: null, deliveredAt: null });
  return {
    isCancelled: CANCELLED_STATUSES.has(order.status),
    cancellationRequested: CANCEL_REQUESTED_STATUSES.has(order.status),
    isCancellable: blocker === null,
    cancelBlocker: blocker,
    isPaid: Boolean(order.authorizedDate),
    isInvoiced: shipments.length > 0 || INVOICED_STATUSES.has(order.status),
    isDelivered: shipments.length > 0 && shipments.every((s) => s.delivered),
    hasReturnInvoice: returns.length > 0,
    tracking: {
      isStale: tracking.isStale,
      staleReason: tracking.staleReason,
      daysSinceLastUpdate: tracking.daysSinceLastUpdate,
    },
  };
}

/** One list row from GET /api/oms/pvt/orders. */
function summarizeListItem(i) {
  return {
    orderId: i.orderId,
    sequence: i.sequence ?? null,
    createdAt: i.creationDate ?? null,
    status: i.status ?? null,
    statusLabel: statusLabel(i.status),
    total: money(i.totalValue, i.currencyCode),
    payment: text(i.paymentNames),
    itemCount: i.totalItems ?? null,
    estimatedDelivery: i.ShippingEstimatedDate ?? null,
  };
}

/** Full order view for vtex_get_order. */
function shapeOrder(order, { now = Date.now() } = {}) {
  const currency = order?.storePreferencesData?.currencyCode || null;
  const profile = order.clientProfileData || {};
  const { shipments, returns } = packagesOf(order, { now });
  const totals = {};
  for (const t of order.totals || []) totals[t.id] = money(t.value, currency);
  return {
    orderId: order.orderId,
    sequence: order.sequence ?? null,
    marketplaceOrderId: text(order.marketplaceOrderId),
    status: order.status,
    statusLabel: statusLabel(order.status),
    createdAt: order.creationDate ?? null,
    paidAt: order.authorizedDate ?? null,
    invoicedAt: order.invoicedDate ?? null,
    customer: {
      firstName: text(profile.firstName),
      lastName: text(profile.lastName),
      // The alias is not an address the customer knows; leave it out.
      email: isAliasEmail(profile.email) ? null : text(profile.email),
      phone: text(profile.phone),
      isCorporate: Boolean(profile.isCorporate),
    },
    items: (order.items || []).map((i) => ({
      skuId: i.id,
      productId: i.productId ?? null,
      refId: text(i.refId),
      name: i.name,
      quantity: i.quantity,
      unitPrice: money(i.sellingPrice ?? i.price, currency),
    })),
    total: money(order.value, currency),
    totals,
    payments: paymentsOf(order),
    shippingAddress: addressOf(order),
    delivery: deliveryOf(order),
    shipments,
    returns,
    cancellation: order.cancellationData
      ? {
          reason: text(order.cancellationData.Reason) ?? text(order.cancelReason),
          at: order.cancellationData.CancellationDate ?? null,
          byCustomer: Boolean(order.cancellationData.RequestedByUser),
        }
      : null,
    supportSummary: supportSummary(order, { shipments, returns }),
  };
}

module.exports = {
  STATUS_LABELS,
  CANCELLED_STATUSES,
  CANCEL_REQUESTED_STATUSES,
  statusLabel,
  orderPathId,
  resolveOrder,
  orderContacts,
  assertOrderAccess,
  ownedRows,
  packagesOf,
  deliveryOf,
  cancelBlocker,
  summarizeListItem,
  shapeOrder,
};
