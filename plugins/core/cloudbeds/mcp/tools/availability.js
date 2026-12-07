/**
 * Availability tool: "do you have a room for these dates, and how much?"
 *
 *   cloudbeds_check_availability   getHotels (cached) → getAvailableRoomTypes
 *       https://developers.cloudbeds.com/reference/get_getavailableroomtypes-2
 *
 * Read only. It quotes; it does not book. The guest books through the hotel's
 * booking engine link (getHotelDetails.propertyBookingUrl) or with the team.
 */

const { z } = require("zod");
const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { handle, clean, compact, norm, num, round2, money, stayDates } = require("../lib/format");
const { cbGet } = require("../lib/client");
const { getProperty, getPropertyDetails, stripTags } = require("../lib/property");

const MAX_RESULTS = 10;

const count = (value, fallback, field, min) => {
  if (value === undefined || value === null || value === "") return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > 20) {
    throw toolError("BAD_INPUT", `${field} must be a whole number from ${min} to 20.`, {
      details: { field },
    });
  }
  return n;
};

function shortText(text, max = 240) {
  const plain = stripTags(String(text ?? "").replace(/>/g, "> "))
    .replace(/\s+/g, " ")
    .trim();
  return plain.length > max ? `${plain.slice(0, max - 1)}…` : plain || undefined;
}

/** A room type offer with its price for the whole stay. */
function shapeOffer(room, currency) {
  const nightly = (Array.isArray(room.roomRateDetailed) ? room.roomRateDetailed : [])
    .map((d) => ({ date: clean(d.date), rate: num(d.rate) }))
    .filter((d) => d.date && d.rate !== undefined);
  const total = nightly.length
    ? round2(nightly.reduce((sum, d) => sum + d.rate, 0))
    : num(room.roomRate);
  return {
    sortKey: total ?? Number.POSITIVE_INFINITY,
    offer: compact({
      roomType: clean(room.roomTypeName),
      roomTypeId: clean(String(room.roomTypeID ?? "")),
      description: shortText(room.roomTypeDescription),
      maxGuests: num(room.maxGuests),
      roomsLeft: num(room.roomsAvailable),
      ratePlan: clean(room.ratePlanNamePublic),
      totalForStay: money(total, currency),
      nightlyRates: nightly.map((d) => `${d.date}: ${money(d.rate, currency)}`),
      features: (Array.isArray(room.roomTypeFeatures) ? room.roomTypeFeatures : [])
        .map((f) => (typeof f === "string" ? f : clean(f?.name)))
        .filter(Boolean)
        .slice(0, 8),
    }),
  };
}

function registerAvailabilityTools(server) {
  server.tool(
    "cloudbeds_check_availability",
    "Check which room types are free for the guest's dates and party, with the price for the " +
      "whole stay and per night. Pass check_in and check_out (YYYY-MM-DD) or check_in and " +
      "nights, plus adults and children. Optionally narrow to a room type by name ('double', " +
      "'suite') or apply a promo code. It quotes only and does not book: give the guest the " +
      "booking link it returns, or hand off to the team to book. Prices are Cloudbeds' room " +
      "rates; taxes and fees may be added at booking.",
    {
      check_in: z.string().describe("Arrival date, YYYY-MM-DD, e.g. 2026-12-20"),
      check_out: z
        .string()
        .optional()
        .describe("Departure date, YYYY-MM-DD. Or pass nights instead."),
      nights: z
        .union([z.number(), z.string()])
        .optional()
        .describe("Number of nights, when the guest gave a length instead of a departure date"),
      adults: z
        .union([z.number(), z.string()])
        .optional()
        .describe("Adults in the party (default 1)"),
      children: z
        .union([z.number(), z.string()])
        .optional()
        .describe("Children in the party (default 0)"),
      rooms: z.union([z.number(), z.string()]).optional().describe("Rooms needed (default 1)"),
      room_type: z
        .string()
        .optional()
        .describe("Only room types whose name contains this, e.g. 'double' or 'sea view'"),
      promo_code: z.string().optional().describe("Promo code the guest has, if any"),
    },
    handle(async (args) => {
      const property = await getProperty();
      const stay = stayDates(args, property.timeZone);
      const adults = count(args.adults, 1, "adults", 1);
      const children = count(args.children, 0, "children", 0);
      const rooms = count(args.rooms, 1, "rooms", 1);

      const [response, details] = await Promise.all([
        cbGet("/getAvailableRoomTypes", {
          propertyIDs: property.propertyId,
          startDate: stay.checkIn,
          endDate: stay.checkOut,
          rooms,
          adults,
          children,
          promoCode: clean(args.promo_code),
          detailedRates: true,
        }),
        getPropertyDetails().catch(() => ({})),
      ]);

      const hotel =
        (Array.isArray(response?.data) ? response.data : []).find(
          (h) => String(h.propertyID) === property.propertyId,
        ) || (Array.isArray(response?.data) ? response.data[0] : undefined);
      const currencyRaw = hotel?.propertyCurrency;
      const currency =
        clean((Array.isArray(currencyRaw) ? currencyRaw[0] : currencyRaw)?.currencyCode) ||
        property.currency;
      let roomTypes = Array.isArray(hotel?.propertyRooms) ? hotel.propertyRooms : [];
      const wanted = norm(args.room_type);
      if (wanted) {
        const tokens = wanted.split(" ");
        roomTypes = roomTypes.filter((r) => {
          const name = norm(r.roomTypeName);
          return tokens.every((t) => name.includes(t));
        });
      }
      roomTypes = roomTypes.filter(
        (r) => num(r.roomsAvailable) === undefined || num(r.roomsAvailable) > 0,
      );

      const party =
        `${adults} adult${adults > 1 ? "s" : ""}` +
        (children ? ` and ${children} child${children > 1 ? "ren" : ""}` : "");
      const when = `${stay.checkIn} to ${stay.checkOut} (${stay.nights} night${stay.nights > 1 ? "s" : ""})`;
      const base = {
        checkIn: stay.checkIn,
        checkOut: stay.checkOut,
        nights: stay.nights,
        adults,
        children,
        rooms,
        bookingUrl: details.bookingUrl,
      };

      if (!roomTypes.length) {
        return {
          ...compact(base),
          available: [],
          summary:
            `Nothing is free for ${party}, ${when}` +
            (args.room_type ? ` matching "${args.room_type}"` : "") +
            ".",
          next:
            "Offer other dates (call this tool again) or a different room type, or hand off to " +
            "the team, who may see options the booking engine does not.",
        };
      }

      const offers = roomTypes
        .map((r) => shapeOffer(r, currency))
        .sort((a, b) => a.sortKey - b.sortKey)
        .map((o) => o.offer);
      const shown = offers.slice(0, MAX_RESULTS);
      const cheapest = shown
        .slice(0, 3)
        .map((o) => `${o.roomType}${o.totalForStay ? ` ${o.totalForStay}` : ""}`)
        .join("; ");
      return compact({
        ...base,
        currency,
        available: shown,
        more: offers.length > shown.length ? offers.length - shown.length : undefined,
        summary: `Free for ${party}, ${when}: ${cheapest} (total for the stay).`,
        next: details.bookingUrl
          ? `To book, the guest uses ${details.bookingUrl}, or hand off to the team.`
          : "To book, hand off to the hotel team.",
      });
    }),
  );
}

module.exports = { registerAvailabilityTools };
