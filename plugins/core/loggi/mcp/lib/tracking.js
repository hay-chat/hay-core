/**
 * Pure tracking logic: tracking-code validation and the agent-facing shape of
 * a Loggi tracking answer.
 *
 * GET /v1/companies/{company_id}/packages/{tracking_code}/tracking
 *   → { packages: [ { loggiKey, trackingCode, barcode,
 *        status: { code, highLevelStatus, description, actionRequired?, updatedTime, pickupAgency? },
 *        promisedDate, location: { city, state },
 *        trackingHistory: [ { status: {…}, location: { city, state } } ],
 *        deliveryInformation: { receiverName, receiverDocument, locationDescription, links },
 *        pickup_receipt: { driver_name, license_plate, … }, requestTime } ] }
 * (https://docs.api.loggi.com/reference/trackpackagetrackingcode; status codes from
 * https://docs.api.loggi.com/reference/trackingapi).
 *
 * The tool is customer-facing, so it never returns who received the parcel
 * (receiverName / receiverDocument), the proof-of-delivery links, the pickup
 * driver or vehicle, nor the recipient's address: only the city/state Loggi
 * infers for each status. The Correios agency of a parcel waiting for pickup
 * is a public address and is kept.
 *
 * The result follows the shape of frenet_track_shipment so playbooks can treat
 * the Brazilian logistics plugins alike.
 */

const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { staleTracking } = require("@hay/plugin-sdk/stale-tracking");
const { compact, clean } = require("./format");

const MAX_EVENTS = 20;
const MAX_PACKAGES = 5;
const TRACKING_FORMAT = /^[A-Z0-9][A-Z0-9\-]{5,49}$/;

/** Loggi status code (V2 list) → plain status. */
const STATUS_BY_CODE = {
  1: "label_created",
  2: "cancelled",
  3: "in_transit",
  4: "in_transit",
  5: "delivered",
  6: "delivery_failed",
  7: "returned",
  8: "returned",
  9: "lost",
  10: "awaiting_pickup",
  11: "in_transit",
  12: "delivery_failed",
  13: "in_transit",
  14: "in_transit",
  15: "in_transit",
  16: "in_transit",
  17: "in_transit",
  18: "delivery_failed",
  19: "damaged",
  20: "exception",
  21: "needs_store_action",
  22: "needs_store_action",
  23: "lost",
  24: "held",
  25: "in_transit",
  26: "needs_store_action",
  27: "needs_store_action",
  28: "label_created",
  29: "held",
  30: "in_transit",
  31: "exception",
};

/** What the agent should do next for statuses that are not plain progress. */
const NEXT_STEP = {
  cancelled: "The store cancelled this shipment: hand off to the store team if the customer has questions.",
  delivery_failed:
    "Loggi could not deliver it and will usually try again: tell the customer and hand off to " +
    "the store team if they need to change something.",
  returned: "The parcel is going (or went) back to the store: hand off to the store team.",
  lost: "Loggi reports the parcel as lost or stolen: apologise and hand off to the store team.",
  damaged: "Loggi reports the parcel as damaged: apologise and hand off to the store team.",
  held: "The parcel is held at a tax checkpoint: tell the customer and hand off to the store team.",
  needs_store_action:
    "The shipment is stopped until the store fixes its data with Loggi: hand off to the store " +
    "team. Do not ask the customer for documents.",
  exception: "Loggi reports an internal problem with the parcel: hand off to the store team.",
};

/**
 * Normalise what the customer typed to a tracking code: trimmed, upper case,
 * inner spaces removed. Refuses an empty or implausible value with BAD_INPUT.
 */
function normalizeTrackingCode(input) {
  const code = String(input ?? "")
    .toUpperCase()
    .replace(/\s+/g, "");
  if (!TRACKING_FORMAT.test(code)) {
    throw toolError(
      "BAD_INPUT",
      "That does not look like a Loggi tracking code (6 to 50 letters and digits, e.g. " +
        "AM1007503594LG). Ask the customer for the tracking code from their shipping email.",
      { details: { received: String(input ?? "").slice(0, 40) } },
    );
  }
  return code;
}

function statusOf(code) {
  return STATUS_BY_CODE[Number(code)] || "in_transit";
}

function place(location) {
  const city = clean(location?.city);
  const state = clean(location?.state);
  return city || state ? [city, state].filter(Boolean).join("/") : null;
}

function isoOrNull(value) {
  const text = clean(value);
  return text && Number.isFinite(new Date(text).getTime()) ? text : null;
}

function actionRequired(status) {
  const a = status?.actionRequired;
  if (!a || typeof a !== "object") return null;
  const out = compact({ label: clean(a.reasonLabel), description: clean(a.reasonDescription) });
  return Object.keys(out).length ? out : null;
}

function pickupAgency(status) {
  const p = status?.pickupAgency;
  if (!p || typeof p !== "object") return null;
  const out = compact({
    address: clean(p.address),
    city: clean(p.city),
    state: clean(p.state),
    cep: clean(p.postalCode),
  });
  return Object.keys(out).length ? out : null;
}

function mapEvent(entry) {
  const s = entry?.status || {};
  return compact({
    timestamp: isoOrNull(s.updatedTime),
    statusCode: Number.isFinite(Number(s.code)) ? Number(s.code) : null,
    status: statusOf(s.code),
    label: clean(s.highLevelStatus),
    description: clean(s.description),
    location: place(entry?.location),
  });
}

const time = (iso) => (iso ? new Date(iso).getTime() : 0);

function notFound(code) {
  return toolError(
    "NOT_FOUND",
    `Loggi has no parcel ${code} for this store. This happens when the code is mistyped, the ` +
      "label was created very recently, or the parcel was shipped by another carrier. Ask the " +
      "customer to check the code and which carrier shipped it. Do not say the parcel is lost.",
    { details: { trackingCode: code } },
  );
}

function summarize(r) {
  const label = r.statusLabel || r.status;
  let text =
    `${r.trackingCode} (Loggi): ${label}` +
    `${r.statusDescription ? ` - ${r.statusDescription}` : ""}` +
    `${r.location ? ` (${r.location})` : ""}` +
    `${r.updatedAt ? `, since ${r.updatedAt}` : ""}.`;
  if (r.delivered) {
    text += ` Delivered${r.deliveredAt ? ` on ${r.deliveredAt}` : ""}.`;
  } else if (r.expectedDelivery) {
    text += ` Expected first delivery attempt: ${r.expectedDelivery}.`;
  }
  if (r.pickupAgency) {
    text +=
      ` Waiting for pickup at the Correios agency ${[r.pickupAgency.address, r.pickupAgency.city, r.pickupAgency.state]
        .filter(Boolean)
        .join(", ")}.`;
  }
  if (NEXT_STEP[r.status]) {
    text += ` ${NEXT_STEP[r.status]}`;
  } else if (r.actionRequired) {
    text += ` ${NEXT_STEP.needs_store_action}`;
  } else if (r.tracking.isStale) {
    text +=
      ` No movement for ${r.tracking.daysSinceLastUpdate} days (the store's limit is ` +
      `${r.tracking.thresholdDays}): tell the customer honestly and hand off to the store team ` +
      "so they can open an inquiry with Loggi.";
  }
  return text;
}

/** One Loggi package → the agent-facing tracking result. */
function shapePackage(pkg, requestedCode, now) {
  const status = pkg?.status || {};
  const history = (Array.isArray(pkg?.trackingHistory) ? pkg.trackingHistory : [])
    .map(mapEvent)
    .sort((a, b) => time(b.timestamp) - time(a.timestamp));
  const current = mapEvent({ status, location: pkg?.location });
  const events = history.length ? history : [current];
  const delivered = statusOf(status.code) === "delivered";
  const deliveredEvent = delivered
    ? events.find((e) => e.status === "delivered") || current
    : null;
  const firstEvent = events[events.length - 1];

  const result = compact({
    trackingCode: clean(pkg?.trackingCode) || requestedCode,
    carrier: "Loggi",
    status: current.status,
    statusCode: current.statusCode,
    statusLabel: current.label,
    statusDescription: current.description,
    location: current.location,
    updatedAt: current.timestamp,
    delivered,
    deliveredAt: deliveredEvent?.timestamp ?? null,
    expectedDelivery: delivered ? null : clean(pkg?.promisedDate),
    actionRequired: actionRequired(status),
    pickupAgency: pickupAgency(status),
    lastEvent: events[0],
    eventCount: events.length,
    events: events.slice(0, MAX_EVENTS),
    // No carrier movement for longer than the store's threshold. The first
    // event stands in for "shipped".
    tracking: staleTracking({
      shippedAt: firstEvent.timestamp || null,
      lastEventAt: events[0].timestamp || null,
      deliveredAt: delivered ? deliveredEvent?.timestamp || "delivered" : null,
      now,
    }),
  });
  result.summary = summarize(result);
  return result;
}

/**
 * The tool result for one tracking code from the raw Loggi answer.
 *
 * @param {string} code - normalised tracking code
 * @param {object|null} raw - Loggi response body (null on 404)
 * @param {{ now?: Date|number }} [options]
 */
function buildTracking(code, raw, { now = Date.now() } = {}) {
  const packages = Array.isArray(raw?.packages) ? raw.packages : [];
  if (!packages.length) throw notFound(code);
  const shaped = packages.slice(0, MAX_PACKAGES).map((p) => shapePackage(p, code, now));
  if (shaped.length === 1) return shaped[0];
  return {
    trackingCode: code,
    packageCount: packages.length,
    packages: shaped,
    summary:
      `${packages.length} Loggi parcels carry ${code}. ` +
      shaped.map((p, i) => `Parcel ${i + 1}: ${p.summary}`).join(" "),
  };
}

module.exports = {
  normalizeTrackingCode,
  buildTracking,
  statusOf,
  mapEvent,
  MAX_EVENTS,
};
