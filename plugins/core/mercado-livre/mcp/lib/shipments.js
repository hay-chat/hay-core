/**
 * Mercado Envios shipments. GET /shipments/{id} needs the `x-format-new: true`
 * header. The buyer's address and phone are never returned to the agent:
 * only the destination city/state.
 *
 * @see https://developers.mercadolivre.com.br/pt-br/gerenciamento-de-envios
 */

const { mlApi, mlGetOptional } = require("./client");
const { compact } = require("./format");

const NEW_FORMAT = { "x-format-new": "true" };

const SHIPMENT_STATUS = {
  pending: "created, not ready to be prepared yet",
  handling: "being prepared by the seller",
  ready_to_ship: "ready to ship / handed to the carrier",
  shipped: "on the way",
  delivered: "delivered",
  not_delivered: "not delivered (failed delivery or returned)",
  not_verified: "under review by Mercado Livre",
  cancelled: "cancelled",
};

const LOGISTIC_TYPE = {
  fulfillment: "Mercado Livre Full: Mercado Livre stores, packs and ships it",
  cross_docking: "Mercado Envios Coleta: picked up from the seller by Mercado Livre",
  xd_drop_off: "seller drops it at a Mercado Livre agency",
  drop_off: "seller drops it at a carrier or post office",
  self_service: "Mercado Envios Flex: delivered by the seller's own courier",
  default: "Mercado Envios standard",
};

const dateOf = (field) => (field && typeof field === "object" ? field.date || null : field || null);

/** The short status shown inside an order. */
function shipmentBrief(shipment) {
  if (!shipment) return null;
  const logisticType = shipment.logistic?.type || shipment.logistic_type;
  return compact({
    id: String(shipment.id),
    status: shipment.status,
    substatus: shipment.substatus,
    statusText: SHIPMENT_STATUS[shipment.status] || shipment.status,
    logistic: LOGISTIC_TYPE[logisticType] || logisticType || null,
    trackingNumber: shipment.tracking_number,
    estimatedDelivery: dateOf(shipment.lead_time?.estimated_delivery_time),
  });
}

async function getShipment(id) {
  return mlApi("GET", `/shipments/${encodeURIComponent(id)}`, { headers: NEW_FORMAT });
}

/** Full tracking: shipment, carrier, delays and status history, read in parallel. */
async function getTracking(id) {
  const path = `/shipments/${encodeURIComponent(id)}`;
  const [shipment, carrier, delays, history] = await Promise.all([
    getShipment(id),
    mlGetOptional(`${path}/carrier`, { headers: NEW_FORMAT }),
    mlGetOptional(`${path}/delays`, { headers: NEW_FORMAT }),
    mlGetOptional(`${path}/history`, { headers: NEW_FORMAT }),
  ]);
  const lead = shipment.lead_time || {};
  const address = shipment.destination?.shipping_address || {};
  const events = Array.isArray(history) ? history : [];
  const destination = compact({ city: address.city?.name, state: address.state?.name });
  return compact({
    ...shipmentBrief(shipment),
    trackingMethod: shipment.tracking_method,
    carrier: carrier ? compact({ name: carrier.name, trackingUrl: carrier.url }) : null,
    shippingMethod: lead.shipping_method?.name,
    estimatedDelivery: dateOf(lead.estimated_delivery_time),
    estimatedDeliveryExtended: dateOf(lead.estimated_delivery_extended),
    // Past this date, if it has not arrived, the buyer may cancel and get their money back.
    deliveryLimit: dateOf(lead.estimated_delivery_limit),
    deliveryFinal: dateOf(lead.estimated_delivery_final),
    destination: Object.keys(destination).length ? destination : null,
    delays: (delays?.delays || []).map((d) => compact({ type: d.type, since: d.date })),
    history: events
      .map((e) => compact({ status: e.status, substatus: e.substatus, at: e.date }))
      .sort((a, b) => String(a.at).localeCompare(String(b.at)))
      .slice(-8),
  });
}

module.exports = { getShipment, getTracking, shipmentBrief, SHIPMENT_STATUS, LOGISTIC_TYPE };
