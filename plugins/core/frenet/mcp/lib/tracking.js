/**
 * Pure tracking logic: tracking-number validation and the agent-facing shape of
 * a Frenet tracking answer (POST /tracking/trackinginfo →
 * { TrackingNumber, TrackingUrl, ServiceDescrition, ErrorMessage,
 *   TrackingEvents: [ { EventDateTime, EventLocation, EventDescription, EventType } ] },
 * field names, typos included, from https://docs.frenet.com.br/reference/trackorder).
 *
 * The result has the same shape as correios_track_shipment so playbooks can
 * treat the Brazilian logistics plugins alike.
 */

const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { staleTracking } = require("@hay/plugin-sdk/stale-tracking");
const { compact, fold, toIso } = require("./format");

const MAX_EVENTS = 20;
const TRACKING_FORMAT = /^[A-Z0-9][A-Z0-9.\-/]{3,49}$/;

/**
 * Normalise what the customer typed to a tracking number: trimmed, upper case,
 * inner spaces removed. Refuses an empty or implausible value with BAD_INPUT.
 */
function normalizeTrackingNumber(input) {
  const code = String(input ?? "")
    .toUpperCase()
    .replace(/\s+/g, "");
  if (!TRACKING_FORMAT.test(code)) {
    throw toolError(
      "BAD_INPUT",
      "That does not look like a tracking number (4 to 50 letters and digits, e.g. " +
        "AA123456789BR for Correios). Ask the customer for the tracking number from their " +
        "shipping email.",
      { details: { received: String(input ?? "").slice(0, 40) } },
    );
  }
  return code;
}

/**
 * Event → plain status. Frenet relays each carrier's own wording, so the status
 * is read from the description (Portuguese, as carriers write it).
 * TODO(verify): EventType values are not documented; they are returned as
 * `type` but not interpreted.
 */
const STATUS_RULES = [
  // First: "Objeto entregue ao remetente" is a return, not a delivery to the customer.
  ["returned", /(devolvid|devolucao|devolvendo|ao remetente)/],
  [
    "delivery_failed",
    /(nao entregue|nao foi possivel entregar|ausente|tentativa de entrega|endereco incorreto|recusad|extraviad|roubad)/,
  ],
  ["out_for_delivery", /(saiu para entrega|em rota de entrega|saiu para a entrega)/],
  ["awaiting_pickup", /(aguardando retirada|disponivel para retirada|retirar no|retire)/],
  ["delivered", /(entregue|entrega realizada|entrega efetuada|delivered)/],
];

function eventStatus(description) {
  const text = fold(description);
  for (const [status, pattern] of STATUS_RULES) {
    if (pattern.test(text)) return status;
  }
  return "in_transit";
}

function mapEvent(event) {
  return compact({
    timestamp: toIso(event?.EventDateTime),
    rawTimestamp: toIso(event?.EventDateTime) ? null : event?.EventDateTime,
    description: event?.EventDescription,
    location: event?.EventLocation,
    type: event?.EventType,
    status: eventStatus(event?.EventDescription),
  });
}

const time = (iso) => (iso ? new Date(iso).getTime() : 0);

function notFound(code, frenetMessage, carrier) {
  return toolError(
    "NOT_FOUND",
    `${carrier ? `${carrier} via ` : ""}Frenet returned no tracking events for ${code}. This ` +
      "happens when the number is mistyped, the parcel was posted very recently (events can " +
      "take a business day to appear), or the carrier is a different one. Ask the customer to " +
      "check the number and which carrier shipped it. Do not say the parcel is lost.",
    {
      details: {
        trackingCode: code,
        ...(carrier ? { carrier } : {}),
        ...(frenetMessage ? { frenetMessage } : {}),
      },
    },
  );
}

function summarize(r) {
  const last = r.lastEvent;
  let text =
    `${r.trackingCode}${r.carrier || r.service ? ` (${[r.carrier, r.service].filter(Boolean).join(" ")})` : ""}: ` +
    `"${last.description || "no description"}"` +
    `${last.location ? ` at ${last.location}` : ""}` +
    `${last.timestamp || last.rawTimestamp ? ` on ${last.timestamp || last.rawTimestamp}` : ""}.`;
  if (r.delivered) {
    text += ` Delivered${r.deliveredAt ? ` on ${r.deliveredAt}` : ""}.`;
  } else if (r.status === "returned") {
    text += " The parcel is being returned to the store: hand off to the store team.";
  } else if (r.status === "delivery_failed") {
    text +=
      " The carrier could not deliver it: tell the customer and hand off to the store team if " +
      "they need a new attempt.";
  } else if (r.tracking.isStale) {
    text +=
      ` No movement for ${r.tracking.daysSinceLastUpdate} days (the store's limit is ` +
      `${r.tracking.thresholdDays}): tell the customer honestly and hand off to the store team ` +
      "so they can open an inquiry with the carrier.";
  }
  if (r.trackingUrl) text += ` Customer tracking link: ${r.trackingUrl}`;
  return text;
}

/**
 * The tool result for one tracking number from the raw Frenet answer.
 *
 * @param {string} code - normalised tracking number
 * @param {object|null} raw - Frenet response body
 * @param {{ carrier?: string, service?: string, serviceCode?: string }} service
 * @param {{ now?: Date|number }} [options]
 */
function buildTracking(code, raw, service = {}, { now = Date.now() } = {}) {
  const rawEvents = Array.isArray(raw?.TrackingEvents) ? raw.TrackingEvents : [];
  const errorMessage =
    typeof raw?.ErrorMessage === "string" && raw.ErrorMessage.trim()
      ? raw.ErrorMessage.trim()
      : null;
  if (!rawEvents.length) throw notFound(code, errorMessage, service.carrier);

  const events = rawEvents.map(mapEvent).sort((a, b) => time(b.timestamp) - time(a.timestamp));
  const lastEvent = events[0];
  const firstEvent = events[events.length - 1];
  const deliveredEvent = events.find((e) => e.status === "delivered") || null;
  const delivered = Boolean(deliveredEvent);

  const result = compact({
    trackingCode: raw?.TrackingNumber ? String(raw.TrackingNumber).trim() : code,
    carrier: service.carrier,
    service: raw?.ServiceDescrition || service.service,
    serviceCode: service.serviceCode,
    status: delivered ? "delivered" : lastEvent.status,
    statusDescription: lastEvent.description,
    delivered,
    deliveredAt: deliveredEvent?.timestamp ?? null,
    lastEvent,
    eventCount: events.length,
    events: events.slice(0, MAX_EVENTS),
    // D6-9: no carrier movement for longer than the store's threshold. The
    // first event stands in for "shipped" (tracking starts at posting).
    tracking: staleTracking({
      shippedAt: firstEvent.timestamp || null,
      lastEventAt: lastEvent.timestamp || null,
      deliveredAt: deliveredEvent ? deliveredEvent.timestamp || "delivered" : null,
      now,
    }),
    trackingUrl: typeof raw?.TrackingUrl === "string" ? raw.TrackingUrl.trim() : null,
  });
  result.summary = summarize(result);
  return result;
}

module.exports = {
  normalizeTrackingNumber,
  buildTracking,
  mapEvent,
  eventStatus,
  MAX_EVENTS,
};
