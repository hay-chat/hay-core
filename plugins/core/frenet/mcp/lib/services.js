/**
 * The carriers and services active on the merchant's Frenet account
 * (GET /shipping/info → { Message, ShippingSeviceAvailableArray: [ { ServiceCode,
 * ServiceDescription, Carrier, CarrierCode } ] }; "Sevice" is Frenet's spelling).
 *
 * Tracking needs a service code; customers know a carrier name at most, so the
 * tracking tool resolves one here.
 */

const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { frenet, providerMessage } = require("./client");
const { compact, fold } = require("./format");

const CACHE_MS = 10 * 60 * 1000;
/** A Correios object code: 2 letters, 9 digits, 2 letters (e.g. AA123456789BR). */
const CORREIOS_CODE = /^[A-Z]{2}\d{9}[A-Z]{2}$/;

let cache = null;

function resetServicesCache() {
  cache = null;
}

function shapeService(raw) {
  return compact({
    serviceCode: typeof raw?.ServiceCode === "string" ? raw.ServiceCode.trim() : raw?.ServiceCode,
    service: raw?.ServiceDescription,
    carrier: raw?.Carrier,
    carrierCode: raw?.CarrierCode,
  });
}

/** The services on the account, cached for a few minutes. */
async function fetchServices({ now = Date.now() } = {}) {
  if (cache && now - cache.at < CACHE_MS) return cache.services;
  const data = await frenet("GET", "/shipping/info");
  const list = data?.ShippingSeviceAvailableArray;
  if (!Array.isArray(list)) {
    const said = providerMessage(data);
    throw toolError(
      "PROVIDER_REFUSED",
      `Frenet did not return the account's shipping services${said ? ` (${said})` : ""}. The ` +
        "store team should check the Frenet token and the services enabled in the Frenet panel.",
      { details: { path: "/shipping/info" } },
    );
  }
  const services = list.map(shapeService).filter((s) => s.serviceCode);
  cache = { at: now, services };
  return services;
}

/** Services grouped by carrier, in the order Frenet listed them. */
function groupByCarrier(services) {
  const carriers = new Map();
  for (const s of services) {
    const key = s.carrierCode || s.carrier || "?";
    if (!carriers.has(key)) {
      carriers.set(key, compact({ carrier: s.carrier, carrierCode: s.carrierCode, services: [] }));
    }
    carriers.get(key).services.push(compact({ serviceCode: s.serviceCode, service: s.service }));
  }
  return [...carriers.values()];
}

const isCorreios = (s) => fold(s.carrier).includes("correios") || fold(s.carrierCode) === "cor";

/**
 * Pick the service code to track with, from what the agent knows:
 *  1. `serviceCode` given: an exact service code, or a service name ("SEDEX").
 *  2. `carrier` given: the first service of that carrier (name or code).
 *  3. A Correios-format tracking code: the first Correios service.
 *  4. Only one carrier on the account: its first service.
 * Otherwise BAD_INPUT with the carriers, so the agent can ask the customer.
 *
 * TODO(verify): that Frenet tracks by carrier, i.e. any service code of the
 * carrier that carried the parcel works (PAC vs SEDEX for a Correios code).
 *
 * @returns {Promise<{ serviceCode: string, carrier?: string, service?: string }>}
 */
async function resolveTrackingService({ serviceCode, carrier, trackingCode }) {
  const wanted = String(serviceCode ?? "").trim();
  const services = await fetchServices();

  if (wanted) {
    const exact = services.find((s) => String(s.serviceCode) === wanted);
    if (exact) return exact;
    const byName = services.filter((s) => fold(s.service) === fold(wanted));
    if (byName.length === 1) return byName[0];
    // A code Frenet issued but the account no longer lists: let Frenet decide.
    if (!byName.length && /^[\w.\-]+$/.test(wanted)) return { serviceCode: wanted };
  }

  const carrierQuery = fold(carrier);
  if (carrierQuery) {
    const matches = services.filter(
      (s) =>
        fold(s.carrierCode) === carrierQuery ||
        fold(s.carrier) === carrierQuery ||
        fold(s.carrier).includes(carrierQuery),
    );
    const carriers = groupByCarrier(matches);
    if (carriers.length === 1) return matches[0];
    if (carriers.length > 1) {
      throw toolError(
        "BAD_INPUT",
        `"${carrier}" matches more than one carrier on this Frenet account. Ask the customer ` +
          "which one shipped the order, then call again with that carrier.",
        { details: { matches: carriers.map((c) => c.carrier) } },
      );
    }
  }

  if (!carrierQuery && CORREIOS_CODE.test(trackingCode)) {
    const correios = services.find(isCorreios);
    if (correios) return correios;
  }

  const carriers = groupByCarrier(services);
  if (!carrierQuery && carriers.length === 1) return services[0];

  if (!services.length) {
    throw toolError(
      "PRECONDITION",
      "This Frenet account has no shipping services enabled, so nothing can be tracked. The " +
        "store team needs to enable carriers in the Frenet panel.",
    );
  }
  throw toolError(
    "BAD_INPUT",
    (carrierQuery
      ? `No carrier called "${carrier}" is enabled on this Frenet account. `
      : "Frenet needs to know which carrier shipped this parcel. ") +
      `Ask the customer (or check the order) which carrier it is: ${carriers
        .map((c) => c.carrier)
        .filter(Boolean)
        .join(", ")}. Then call again with carrier or service_code.`,
    { details: { carriers: carriers.map((c) => c.carrier) } },
  );
}

module.exports = {
  fetchServices,
  groupByCarrier,
  resolveTrackingService,
  resetServicesCache,
  CORREIOS_CODE,
};
