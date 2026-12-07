/**
 * Availability and prices for a stay.
 *
 *   services/getAvailability   absolute free rooms per room type per night
 *     https://docs.mews.com/connector-api/operations/services#get-service-availability
 *   rates/getPricing           price per room type per night for one rate
 *     https://docs.mews.com/connector-api/operations/rates#get-rate-pricing
 *
 * A room type is free for a stay when every night has at least one room left.
 */

const { mews } = require("./client");
const { toolError, money, parseDate, nightsBetween, localDate } = require("./format");
const { nightUnits, getRoomTypes, getPublicRates, timeZoneOf } = require("./property");

const MAX_NIGHTS = 30;
const MAX_RATES_PRICED = 3;

/** Validate and normalise a stay request: dates in the property's calendar, guest counts. */
function parseStay(args, enterprise, now = Date.now()) {
  const timeZone = timeZoneOf(enterprise);
  const arrival = parseDate(args.arrival, timeZone, "Arrival", now);
  let departure;
  if (args.departure) {
    departure = parseDate(args.departure, timeZone, "Departure", now);
  } else if (args.nights) {
    const n = Number(args.nights);
    if (!Number.isInteger(n) || n < 1) throw toolError("BAD_INPUT", "nights must be a whole number of at least 1.");
    const t = Date.parse(`${arrival}T00:00:00Z`) + n * 86400000;
    departure = new Date(t).toISOString().slice(0, 10);
  } else {
    throw toolError("BAD_INPUT", "Give the departure date or the number of nights.");
  }
  const nights = nightsBetween(arrival, departure);
  if (nights < 1) throw toolError("BAD_INPUT", "The departure date must be after the arrival date.");
  if (nights > MAX_NIGHTS) {
    throw toolError("BAD_INPUT", `Stays longer than ${MAX_NIGHTS} nights are quoted by the hotel team; hand off.`);
  }
  if (arrival < localDate(now, timeZone)) {
    throw toolError("BAD_INPUT", `Arrival ${arrival} is in the past (property time ${timeZone}). Check the dates.`);
  }
  const adults = args.adults === undefined ? 1 : Number(args.adults);
  const children = args.children === undefined ? 0 : Number(args.children);
  if (!Number.isInteger(adults) || adults < 1 || adults > 20) {
    throw toolError("BAD_INPUT", "adults must be a whole number from 1 to 20.");
  }
  if (!Number.isInteger(children) || children < 0 || children > 20) {
    throw toolError("BAD_INPUT", "children must be a whole number from 0 to 20.");
  }
  return { arrival, departure, nights, adults, children, timeZone };
}

/** Free rooms per room type for every night of the stay → Map(categoryId → min free). */
async function freeRooms(serviceId, stay) {
  const data = await mews("services/getAvailability", {
    ServiceId: serviceId,
    ...nightUnits(stay.arrival, stay.departure, stay.timeZone),
  });
  const free = new Map();
  for (const c of data?.CategoryAvailabilities || []) {
    const values = Array.isArray(c.Availabilities) ? c.Availabilities.map(Number) : [];
    free.set(c.CategoryId, values.length ? Math.max(0, Math.min(...values)) : 0);
  }
  return free;
}

/** Stay totals per room type for one rate → Map(categoryId → { gross, net, currency }). */
async function ratePrices(rateId, stay) {
  const data = await mews("rates/getPricing", {
    RateId: rateId,
    ...nightUnits(stay.arrival, stay.departure, stay.timeZone),
  });
  const totals = new Map();
  for (const c of data?.CategoryPrices || []) {
    const nights = Array.isArray(c.AmountPrices) ? c.AmountPrices : [];
    if (nights.length < stay.nights || nights.some((p) => !Number.isFinite(Number(p?.GrossValue)))) continue;
    totals.set(c.CategoryId, {
      currency: nights[0]?.Currency || data?.Currency || null,
      gross: nights.reduce((sum, p) => sum + Number(p.GrossValue), 0),
      net: nights.reduce((sum, p) => sum + Number(p.NetValue ?? p.GrossValue), 0),
    });
  }
  return totals;
}

/**
 * Room types with free rooms for the whole stay, the guests they fit, and the stay price on
 * the property's public rates (default rate first, at most three priced).
 */
async function quoteStay(service, enterprise, stay) {
  const [roomTypes, rates, free] = await Promise.all([
    getRoomTypes(service.Id),
    getPublicRates(service.Id),
    freeRooms(service.Id, stay),
  ]);
  const priced = rates.slice(0, MAX_RATES_PRICED);
  const prices = await Promise.all(priced.map((r) => ratePrices(r.id, stay)));
  const guests = stay.adults + stay.children;
  const showNet = enterprise.Pricing === "Net";

  const options = [...roomTypes.values()]
    .sort((a, b) => a.ordering - b.ordering)
    .map((type) => {
      const rateOptions = priced
        .map((rate, i) => {
          const p = prices[i].get(type.id);
          if (!p) return null;
          return {
            rate: rate.name,
            rateId: rate.id,
            total: money(showNet ? p.net : p.gross),
            perNightAverage: money((showNet ? p.net : p.gross) / stay.nights),
            currency: p.currency,
            taxes: showNet ? "excluded" : "included",
          };
        })
        .filter(Boolean);
      const maxGuests = type.capacity === null ? null : type.capacity + (type.extraCapacity || 0);
      return {
        roomType: type.name,
        roomTypeId: type.id,
        description: type.description,
        roomsLeft: free.get(type.id) ?? 0,
        maxGuests,
        fitsParty: maxGuests === null ? null : maxGuests >= guests,
        rates: rateOptions,
      };
    });
  return {
    available: options.filter((o) => o.roomsLeft > 0 && o.fitsParty !== false),
    unavailable: options.filter((o) => !(o.roomsLeft > 0 && o.fitsParty !== false)),
  };
}

module.exports = { parseStay, freeRooms, ratePrices, quoteStay, MAX_NIGHTS };
