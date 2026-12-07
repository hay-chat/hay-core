/**
 * The property behind the access token: its configuration, the bookable stay service,
 * room types (resource categories), public rates and age categories.
 *
 * Connector API operations (https://docs.mews.com/connector-api/operations/...):
 *   configuration/get        enterprise name, contact, address, time zone, currencies, pricing
 *   services/getAll          bookable services with StartOffset / EndOffset (check-in / out)
 *   resourceCategories/getAll  room types of a service (names, capacity)
 *   rates/getAll             rates of a service (IsPublic / IsEnabled / IsActive)
 *   ageCategories/getAll     Adult / Child categories needed to book
 *
 * Property configuration changes rarely, so each answer is cached for a few minutes per process.
 */

const { mews, mewsAll } = require("./client");
const { toolError, fold, localized, durationMs, clockTime, localMidnightUtc, addDays } = require("./format");

const CACHE_MS = 10 * 60 * 1000;
const cache = new Map();

async function cached(key, load) {
  const hit = cache.get(key);
  if (hit && hit.expires > Date.now()) return hit.value;
  const value = await load();
  cache.set(key, { value, expires: Date.now() + CACHE_MS });
  return value;
}

/** Tests reset the cache between cases. */
function clearPropertyCache() {
  cache.clear();
}

/** configuration/get → the enterprise (hotel) the access token belongs to. */
async function getEnterprise() {
  return cached("enterprise", async () => {
    const data = await mews("configuration/get");
    const enterprise = data?.Enterprise;
    if (!enterprise) throw toolError("PROVIDER_DOWN", "Mews did not return the property's configuration.");
    return enterprise;
  });
}

function timeZoneOf(enterprise) {
  return enterprise.TimeZoneIdentifier || "UTC";
}

function defaultCurrency(enterprise) {
  const currencies = Array.isArray(enterprise.Currencies) ? enterprise.Currencies : [];
  return (currencies.find((c) => c.IsDefault) || currencies.find((c) => c.IsEnabled) || {}).Currency || null;
}

function serviceName(service) {
  return localized(service.Names, service.Name || null);
}

/** Every name a service goes by (all translations), for matching what the hotel typed. */
function serviceNames(service) {
  const names = service.Names && typeof service.Names === "object" ? Object.values(service.Names) : [];
  return [...names, service.Name].filter((n) => typeof n === "string" && n.trim()).map(fold);
}

/**
 * The bookable service guests stay in. The hotel can name it in the plugin settings
 * (MEWS_SERVICE_NAME); otherwise the first active bookable service with nightly time units.
 */
async function getStayService() {
  return cached("stayService", async () => {
    const services = await mewsAll("services/getAll", {}, "Services", { max: 200 });
    const bookable = services
      .filter((s) => s.IsActive !== false && s.Data?.Discriminator === "Bookable")
      .sort((a, b) => (a.Ordering ?? 0) - (b.Ordering ?? 0));
    const wanted = fold(process.env.MEWS_SERVICE_NAME);
    if (wanted) {
      const named =
        bookable.find((s) => serviceNames(s).includes(wanted)) ||
        bookable.find((s) => serviceNames(s).some((n) => n.includes(wanted)));
      if (named) return named;
      console.error("[mews] configured stay service not found; using the default bookable service");
    }
    const nightly = bookable.find((s) => (s.Data?.Value?.TimeUnitPeriod || "Day") === "Day");
    const service = nightly || bookable[0];
    if (!service) {
      throw toolError(
        "PRECONDITION",
        "This Mews property has no active bookable service, so stays cannot be looked up. " +
          "Hand off to the hotel team.",
      );
    }
    return service;
  });
}

/** Check-in / check-out clock times of a bookable service ("15:00", "12:00"). */
function stayTimes(service) {
  const value = service.Data?.Value || {};
  return {
    checkInFrom: clockTime(durationMs(value.StartOffset)),
    checkOutBy: clockTime(durationMs(value.EndOffset)),
  };
}

/** UTC start/end of a stay from arrival to departure (local dates), using the service offsets. */
function stayInterval(service, arrival, departure, timeZone) {
  const value = service.Data?.Value || {};
  const start = localMidnightUtc(arrival, timeZone) + (durationMs(value.StartOffset) ?? 0);
  const end = localMidnightUtc(departure, timeZone) + (durationMs(value.EndOffset) ?? 0);
  return { startUtc: new Date(start).toISOString(), endUtc: new Date(end).toISOString() };
}

/** First and last time-unit (night) starts for a stay, as the availability/pricing calls want them. */
function nightUnits(arrival, departure, timeZone) {
  return {
    FirstTimeUnitStartUtc: new Date(localMidnightUtc(arrival, timeZone)).toISOString(),
    LastTimeUnitStartUtc: new Date(localMidnightUtc(addDays(departure, -1), timeZone)).toISOString(),
  };
}

/** Room types of the service, keyed by id. */
async function getRoomTypes(serviceId) {
  return cached(`roomTypes:${serviceId}`, async () => {
    const categories = await mewsAll(
      "resourceCategories/getAll",
      { ServiceIds: [serviceId], ActivityStates: ["Active"] },
      "ResourceCategories",
      { max: 500 },
    );
    const byId = new Map();
    for (const c of categories.filter((c) => c.IsActive !== false)) {
      byId.set(c.Id, {
        id: c.Id,
        name: localized(c.Names, localized(c.ShortNames, "Room")),
        description: localized(c.Descriptions, null),
        capacity: c.Capacity ?? null,
        extraCapacity: c.ExtraCapacity ?? null,
        ordering: c.Ordering ?? 0,
      });
    }
    return byId;
  });
}

/** Rates of the service, keyed by id (all active ones, public or not, so names resolve). */
async function getRates(serviceId) {
  return cached(`rates:${serviceId}`, async () => {
    const rates = await mewsAll(
      "rates/getAll",
      {
        ServiceIds: [serviceId],
        ActivityStates: ["Active"],
        Extent: { Rates: true, AvailabilityBlockAssignments: false },
      },
      "Rates",
      { max: 2000, pageSize: 500 },
    );
    const byId = new Map();
    for (const r of rates) {
      byId.set(r.Id, {
        id: r.Id,
        name: localized(r.ExternalNames, localized(r.Names, r.Name || r.ShortName || "Rate")),
        description: localized(r.Description, null),
        bookable: r.IsActive !== false && r.IsEnabled !== false && r.IsPublic === true,
        isDefault: r.IsDefault === true,
      });
    }
    return byId;
  });
}

/** Rates a guest may be offered: active, enabled and public; the default rate first. */
async function getPublicRates(serviceId) {
  const rates = [...(await getRates(serviceId)).values()].filter((r) => r.bookable);
  return rates.sort((a, b) => Number(b.isDefault) - Number(a.isDefault));
}

async function getAgeCategories(serviceId) {
  return cached(`ageCategories:${serviceId}`, async () => {
    const categories = await mewsAll(
      "ageCategories/getAll",
      { ServiceIds: [serviceId], ActivityStates: ["Active"] },
      "AgeCategories",
      { max: 50 },
    );
    return {
      adult: categories.find((c) => c.Classification === "Adult") || null,
      child: categories.find((c) => c.Classification === "Child") || null,
    };
  });
}

/**
 * Resolve a room type the guest named ("double", "Deluxe King") leniently. One match → it;
 * several → AMBIGUOUS-style BAD_INPUT listing the candidates; none → the full list.
 */
function matchRoomType(roomTypes, wanted) {
  const all = [...roomTypes.values()];
  const key = fold(wanted);
  const exact = all.filter((t) => fold(t.name) === key || t.id === wanted);
  if (exact.length === 1) return exact[0];
  const partial = all.filter((t) => fold(t.name).includes(key));
  if (partial.length === 1) return partial[0];
  const candidates = (partial.length ? partial : all).map((t) => t.name);
  throw toolError(
    "BAD_INPUT",
    partial.length
      ? `"${wanted}" matches several room types (${candidates.join(", ")}). Ask the guest which one.`
      : `No room type called "${wanted}". Room types at this property: ${candidates.join(", ")}.`,
    { details: { matches: candidates } },
  );
}

module.exports = {
  getEnterprise,
  timeZoneOf,
  defaultCurrency,
  getStayService,
  serviceName,
  stayTimes,
  stayInterval,
  nightUnits,
  getRoomTypes,
  getRates,
  getPublicRates,
  getAgeCategories,
  matchRoomType,
  clearPropertyCache,
};
