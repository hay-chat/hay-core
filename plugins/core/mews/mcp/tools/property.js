/**
 * Property tools: the hotel's own facts, and rooms and prices for dates.
 *
 *   mews_get_property_info    configuration/get + services/getAll + resourceCategories/getAll
 *   mews_check_availability   services/getAvailability + rates/getPricing (public rates)
 */

const { z } = require("zod");
const { ok, fail, READ } = require("../lib/format");
const {
  getEnterprise,
  timeZoneOf,
  defaultCurrency,
  getStayService,
  serviceName,
  stayTimes,
  getRoomTypes,
  matchRoomType,
} = require("../lib/property");
const { parseStay, quoteStay } = require("../lib/stays");

const MAX_OPTIONS = 15;

const STAY_INPUT = {
  arrival: z.string().describe('Arrival date, YYYY-MM-DD in the hotel\'s calendar, e.g. "2026-12-20". "today" and "tomorrow" work too.'),
  departure: z.string().optional().describe('Departure date, YYYY-MM-DD, e.g. "2026-12-23". Or pass nights.'),
  nights: z.number().int().optional().describe("Number of nights, when the guest gave that instead of a departure date."),
  adults: z.number().int().optional().describe("Adults staying (default 1)."),
  children: z.number().int().optional().describe("Children staying (default 0)."),
};

function registerPropertyTools(server) {
  server.registerTool(
    "mews_get_property_info",
    {
      description:
        "The hotel's own details from Mews: name, address, phone, email, website, time zone, " +
        "check-in from / check-out by times, accepted currencies, whether prices include tax, and " +
        "its room types with capacity. Use it for questions like \"what time is check-in?\" or " +
        "\"what kind of rooms do you have?\".",
      inputSchema: {},
      annotations: READ,
    },
    async () => {
      try {
        const [enterprise, service] = await Promise.all([getEnterprise(), getStayService()]);
        const roomTypes = await getRoomTypes(service.Id);
        const address = enterprise.Address || {};
        const times = stayTimes(service);
        return ok({
          name: enterprise.Name ?? null,
          address: {
            line1: address.Line1 ?? null,
            line2: address.Line2 ?? null,
            city: address.City ?? null,
            postalCode: address.PostalCode ?? null,
            countryCode: address.CountryCode ?? null,
          },
          phone: enterprise.Phone ?? null,
          email: enterprise.Email ?? null,
          website: enterprise.WebsiteUrl ?? null,
          timeZone: timeZoneOf(enterprise),
          stayService: serviceName(service),
          checkInFrom: times.checkInFrom,
          checkOutBy: times.checkOutBy,
          currencies: (enterprise.Currencies || []).filter((c) => c.IsEnabled !== false).map((c) => c.Currency),
          pricesIncludeTax: enterprise.Pricing !== "Net",
          roomTypes: [...roomTypes.values()]
            .sort((a, b) => a.ordering - b.ordering)
            .map((t) => ({
              name: t.name,
              description: t.description,
              maxGuests: t.capacity === null ? null : t.capacity + (t.extraCapacity || 0),
            })),
          summary:
            `${enterprise.Name}: check-in from ${times.checkInFrom ?? "(not set)"}, check-out by ` +
            `${times.checkOutBy ?? "(not set)"} (${timeZoneOf(enterprise)}).`,
        });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "mews_check_availability",
    {
      description:
        "Check which room types are free for the guest's dates and party size, with the stay " +
        "price on the hotel's public rates (taxes included or excluded as the hotel prices). Every " +
        "night must have a room left. Prices are a quote: the hotel confirms the final price.",
      inputSchema: {
        ...STAY_INPUT,
        room_type: z.string().optional().describe('Only this room type, as the guest named it, e.g. "double" or "Deluxe King".'),
      },
      annotations: READ,
    },
    async (args) => {
      try {
        const [enterprise, service] = await Promise.all([getEnterprise(), getStayService()]);
        const stay = parseStay(args, enterprise);
        const wanted = args.room_type ? matchRoomType(await getRoomTypes(service.Id), args.room_type) : null;
        const quote = await quoteStay(service, enterprise, stay);
        const keep = (o) => !wanted || o.roomTypeId === wanted.id;
        const allAvailable = quote.available.filter(keep);
        const available = allAvailable.slice(0, MAX_OPTIONS);
        const unavailable = quote.unavailable.filter(keep).map((o) => ({
          roomType: o.roomType,
          reason: o.roomsLeft > 0 ? `fits at most ${o.maxGuests} guests` : "no room left for every night",
        }));
        // Rates can be priced in different currencies: compare in the property's default one.
        const quotes = allAvailable.flatMap((o) => o.rates.map((r) => ({ roomType: o.roomType, ...r })));
        const currency = defaultCurrency(enterprise);
        const comparable = quotes.some((q) => q.currency === currency) ? quotes.filter((q) => q.currency === currency) : quotes;
        const cheapest = comparable.sort((a, b) => Number(a.total) - Number(b.total))[0];
        return ok({
          arrival: stay.arrival,
          departure: stay.departure,
          nights: stay.nights,
          adults: stay.adults,
          children: stay.children,
          timeZone: stay.timeZone,
          available,
          moreAvailable: allAvailable.length - available.length,
          unavailable: unavailable.slice(0, MAX_OPTIONS),
          summary: available.length
            ? `${allAvailable.length} room type(s) free ${stay.arrival} to ${stay.departure}` +
              (cheapest ? `; from ${cheapest.total} ${cheapest.currency} for the stay (${cheapest.roomType}, ${cheapest.rate}).` : ".")
            : `Nothing free ${stay.arrival} to ${stay.departure} for ${stay.adults + stay.children} guest(s)` +
              (wanted ? ` in ${wanted.name}` : "") + ". Suggest other dates or hand off to the hotel team.",
          next: available.length
            ? "If the guest wants to book, call mews_request_booking: the hotel team confirms the request."
            : null,
        });
      } catch (err) {
        return fail(err);
      }
    },
  );
}

module.exports = { registerPropertyTools, STAY_INPUT };
