/**
 * Shipment lookups and the agent-facing shape of an Intelipost shipment order.
 *
 * Lookups (docs.intelipost.com.br, tms-embarcador reference/openapi.json):
 *   GET /shipment_order/tracking_code/{codigo_rastreamento}  → content: [shipment order]
 *   GET /shipment_order/{pedido_de_entrega}                   → content: shipment order
 *   GET /shipment_order/sales_order_number/{sales_order_number}
 *                                         → content: { sales_order_number, shipment_orders: [...] }
 *   GET /shipment_order/end_customer/{pedido_envio}           → content: recipient
 *
 * A shipment order has one or more volumes (parcels), each with its own tracking
 * code, macro status (`shipment_order_volume_state`) and event history
 * (`shipment_order_volume_state_history_array`). The recipient (`end_customer`)
 * is used only to check who may see the order; its address, document, email and
 * phone are never returned.
 */

const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { staleTracking, stalestShipment } = require("@hay/plugin-sdk/stale-tracking");
const { intelipost } = require("./client");
const { compact, clean, dateOnly } = require("./format");

const MAX_SHIPMENTS = 5;
const MAX_EVENTS = 15;

/**
 * Intelipost macro states (GET /tracking/macro_states and the
 * shipment_volume_state values in the reference) → a plain stage the agent can
 * reason about, plus a sentence it can relay.
 */
const STAGES = {
  NEW: ["preparing", "The order was created and is being prepared."],
  CREATED_AT_LOGISTIC_PROVIDER: ["preparing", "The order was registered with the carrier."],
  LABEL_CREATED: ["preparing", "The shipping label was created; the parcel has not left yet."],
  CLARIFY_ADDRESS: [
    "action_required",
    "The store is checking the delivery address before shipping.",
  ],
  CLARIFY_LABEL_FAIL: [
    "action_required",
    "The store is sorting out a problem with the shipping label.",
  ],
  READY_FOR_SHIPPING: ["ready_to_ship", "The parcel is packed and ready to ship."],
  WAITING_FOR_DROP_OFF: ["ready_to_ship", "The parcel is waiting to be handed to the carrier."],
  SHIPPED: ["in_transit", "The parcel left the warehouse with the carrier."],
  IN_TRANSIT: ["in_transit", "The parcel is on its way."],
  TO_BE_DELIVERED: ["out_for_delivery", "The parcel is out for delivery."],
  DELIVERED: ["delivered", "The parcel was delivered."],
  DELIVERY_FAILED: ["delivery_failed", "The carrier could not deliver the parcel."],
  CLARIFY_DELIVERY_FAIL: [
    "delivery_failed",
    "A delivery attempt failed and the store is checking with the carrier.",
  ],
  CANCELLED: ["canceled", "The shipment was cancelled."],
  RETURN_CANCELLED: ["canceled", "The return was cancelled."],
  AUTHORIZATION_CODE_EXPIRED: ["canceled", "The return authorization code expired."],
};

const SHIPPED_STAGES = new Set(["in_transit", "out_for_delivery", "delivery_failed"]);

function stageOf(state) {
  const [stage, description] = STAGES[String(state || "").toUpperCase()] || [
    "unknown",
    "Intelipost reports a status this tool does not know.",
  ];
  return { stage, description };
}

/** Trim what the customer typed to a tracking code: upper case, no spaces. */
function normalizeTrackingCode(input) {
  const code = String(input ?? "")
    .toUpperCase()
    .replace(/\s+/g, "");
  if (!/^[A-Z0-9][A-Z0-9.\-/]{3,49}$/.test(code)) {
    throw toolError(
      "BAD_INPUT",
      "That does not look like a tracking code (4 to 50 letters and digits, e.g. " +
        "PZ562304306BR). Ask the customer for the code from their shipping email.",
      { details: { field: "tracking_code" } },
    );
  }
  return code;
}

/** Trim what the customer typed to an order number: no "#", no "pedido", no spaces. */
function normalizeOrderNumber(input) {
  const number = String(input ?? "")
    .trim()
    .replace(/^(?:pedido|order)(?:\s+n[º°o]\.?)?\s*:?\s+/i, "")
    .replace(/^#\s*/, "")
    .replace(/\s+/g, "");
  if (!/^[A-Za-z0-9][A-Za-z0-9._\-/]{0,59}$/.test(number)) {
    throw toolError(
      "BAD_INPUT",
      "That does not look like an order number. Ask the customer for the order number from " +
        "their order confirmation.",
      { details: { field: "order_number" } },
    );
  }
  return number;
}

/** The emails and phones on the order's recipient, for the identity check. */
function recipientContacts(customer) {
  return {
    emails: [customer?.email].filter(Boolean),
    phones: [customer?.phone, customer?.cellphone].filter(Boolean),
  };
}

const hasContacts = (contacts) => contacts.emails.length > 0 || contacts.phones.length > 0;

/** Event location as "City/UF" only: a delivery event can carry the customer's street. */
function eventPlace(location) {
  if (!location || typeof location !== "object") return null;
  const city = clean(location.city);
  const uf = clean(location.state_code);
  return city ? `${city}${uf ? `/${uf}` : ""}` : null;
}

function mapEvent(event) {
  const micro = event?.shipment_volume_micro_state || {};
  const { stage } = stageOf(event?.shipment_order_volume_state || micro.shipment_volume_state);
  return compact({
    at: clean(event?.event_date_iso) || clean(event?.created_iso),
    stage,
    status:
      clean(event?.shipment_order_volume_state_localized) ||
      clean(micro.shipment_volume_state_localized),
    description: clean(event?.provider_message) || clean(micro.description),
    place: eventPlace(event?.location),
  });
}

const time = (iso) => (iso ? new Date(iso).getTime() || 0 : 0);

function mapParcel(volume, order) {
  const { stage, description } = stageOf(volume?.shipment_order_volume_state);
  const events = (
    Array.isArray(volume?.shipment_order_volume_state_history_array)
      ? volume.shipment_order_volume_state_history_array
      : []
  )
    .map(mapEvent)
    .sort((a, b) => time(b.at) - time(a.at));
  const deliveredAt = clean(volume?.delivered_date);
  const shippedAt = clean(volume?.shipped_date_iso) || clean(order?.shipped_date_iso);
  const tracking = SHIPPED_STAGES.has(stage)
    ? staleTracking({ shippedAt, lastEventAt: events[0]?.at || null, deliveredAt })
    : null;
  return compact({
    trackingCode: clean(volume?.tracking_code) || clean(volume?.logistic_provider_tracking_code),
    stage,
    status: clean(volume?.shipment_order_volume_state_localized),
    statusDescription: description,
    estimatedDelivery:
      dateOnly(volume?.estimated_delivery_date_iso) || dateOnly(order?.estimated_delivery_date_iso),
    shippedAt,
    deliveredAt,
    deliveredLate: volume?.delivered === true ? volume?.delivered_late === true : null,
    lastEvent: events[0] || null,
    events: events.slice(0, MAX_EVENTS),
    eventCount: events.length,
    tracking,
  });
}

/**
 * The agent-facing shipment. `detailed` (the caller owns the order) adds the
 * order numbers and the destination city/state; without it the result holds
 * only what a parcel's tracking code already reveals.
 *
 * @param {object} order - an Intelipost shipment order
 * @param {{ detailed: boolean, trackingCode?: string }} options
 */
function shapeShipment(order, { detailed, trackingCode }) {
  const volumes = Array.isArray(order?.shipment_order_volume_array)
    ? order.shipment_order_volume_array
    : [];
  const matching = trackingCode
    ? volumes.filter(
        (v) =>
          String(v?.tracking_code || "").toUpperCase() === trackingCode ||
          String(v?.logistic_provider_tracking_code || "").toUpperCase() === trackingCode,
      )
    : [];
  const parcels = (matching.length ? matching : volumes).map((v) => mapParcel(v, order));
  const carrier = clean(order?.logistic_provider_name);
  const service = clean(order?.delivery_method_name);
  const customer = order?.end_customer || {};
  const shipment = compact({
    ...(detailed
      ? {
          orderNumber: clean(order?.order_number),
          salesOrderNumber: clean(order?.sales_order_number),
          destination: clean(customer.shipping_city)
            ? `${clean(customer.shipping_city)}${clean(customer.shipping_state_code) ? `/${clean(customer.shipping_state_code)}` : ""}`
            : null,
        }
      : {}),
    carrier,
    service,
    estimatedDelivery: dateOnly(order?.estimated_delivery_date_iso),
    trackingUrl: clean(order?.tracking_url),
    parcels,
    tracking: stalestShipment(parcels.map((p) => p.tracking)),
  });
  shipment.summary = summarize(shipment);
  return shipment;
}

function summarize(shipment) {
  const via = [shipment.carrier, shipment.service].filter(Boolean).join(" ");
  const head = shipment.orderNumber ? `Order ${shipment.orderNumber}` : "Shipment";
  const parcels = shipment.parcels.map((p, i) => {
    const label = shipment.parcels.length > 1 ? `Parcel ${i + 1}` : "";
    const code = p.trackingCode ? ` (${p.trackingCode})` : "";
    const when =
      p.stage === "delivered"
        ? p.deliveredAt
          ? ` on ${dateOnly(p.deliveredAt)}`
          : ""
        : p.estimatedDelivery
          ? `, expected by ${p.estimatedDelivery}`
          : "";
    const last =
      p.lastEvent?.description && p.stage !== "delivered"
        ? ` Last update: ${p.lastEvent.description.replace(/\.$/, "")}${p.lastEvent.at ? ` (${p.lastEvent.at})` : ""}.`
        : "";
    const stale = p.tracking?.isStale
      ? ` No movement for ${p.tracking.daysSinceLastUpdate} days: it looks stuck.`
      : "";
    return `${label}${code}${label || code ? ": " : ""}${p.statusDescription.replace(/\.$/, "")}${when}.${last}${stale}`;
  });
  return `${head}${via ? ` via ${via}` : ""}. ${parcels.join(" ")}`.trim();
}

/** Shipment orders whose parcels carry this tracking code (newest first). */
async function findByTrackingCode(code) {
  const content = await intelipost(
    "GET",
    `/shipment_order/tracking_code/${encodeURIComponent(code)}`,
    { allowNotFound: true },
  );
  return asOrders(content);
}

/**
 * Shipment orders for an order number: the shipment order number first, then
 * the sales order number (one sale can ship as several shipment orders).
 */
async function findByOrderNumber(number) {
  const byOrder = await intelipost("GET", `/shipment_order/${encodeURIComponent(number)}`, {
    allowNotFound: true,
  });
  const direct = asOrders(byOrder);
  if (direct.length) return direct;
  const bySale = await intelipost(
    "GET",
    `/shipment_order/sales_order_number/${encodeURIComponent(number)}`,
    { allowNotFound: true },
  );
  return asOrders(bySale?.shipment_orders);
}

/** The recipient of an order, read separately when the order came without one. */
async function fetchRecipient(orderNumber) {
  if (!clean(orderNumber)) return null;
  return intelipost("GET", `/shipment_order/end_customer/${encodeURIComponent(orderNumber)}`, {
    allowNotFound: true,
  });
}

function asOrders(content) {
  const list = Array.isArray(content)
    ? content
    : content && typeof content === "object"
      ? [content]
      : [];
  return list
    .filter((o) => o && typeof o === "object" && (o.order_number || o.id))
    .sort((a, b) => time(b.created_iso) - time(a.created_iso));
}

module.exports = {
  MAX_SHIPMENTS,
  STAGES,
  stageOf,
  normalizeTrackingCode,
  normalizeOrderNumber,
  recipientContacts,
  hasContacts,
  shapeShipment,
  findByTrackingCode,
  findByOrderNumber,
  fetchRecipient,
};
