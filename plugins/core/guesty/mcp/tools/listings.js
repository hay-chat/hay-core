/**
 * Property tools anyone may use (no reservation needed): what a property
 * offers, and whether it is free (and for how much) on given dates. Neither
 * returns a street address or entry details.
 *
 *   guesty_get_listing_info     description, amenities, house rules, times, policies
 *   guesty_check_availability   free nights + a price quote for one property, or the
 *                               properties free on those dates
 *
 * @see https://open-api-docs.guesty.com/reference/get_availability-pricing-api-calendar-listings-minified-listingid.md
 *      GET /availability-pricing/api/calendar/listings/minified/{id}
 * @see https://open-api-docs.guesty.com/reference/quotesopenapicontroller_create.md  POST /quotes
 * @see https://open-api-docs.guesty.com/docs/reservations-v3-booking-flow.md          quote payload
 * @see https://open-api-docs.guesty.com/docs/searching-for-available-listings-and-all-listings.md
 *      GET /listings?available={"checkIn","checkOut","minOccupancy"}
 */

const { z } = require("zod");
const { toolError, toolErrorResult } = require("@hay/plugin-sdk/tool-errors");
const { guestyApi } = require("../lib/client");
const { resolveListing, getHouseRules, publicListing, publicPlace, listingName } = require("../lib/listings");
const {
  parseDate,
  addDays,
  daysBetween,
  todayIn,
  formatDay,
  formatMoney,
  round2,
} = require("../lib/format");

const ok = (payload) => ({ content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] });

const MAX_NIGHTS = 90;
const MAX_LISTED = 10;
const AVAILABILITY_FIELDS = "title nickname timezone accommodates terms";

const LISTING = z
  .string()
  .optional()
  .describe(
    "The property: its name as the guest says it (partial is fine, e.g. \"beach house\") or the " +
      "listingId from guesty_find_reservation. Leave empty when the host has a single property.",
  );

const RULE_LINES = [
  ["petsAllowed", "pets allowed", "no pets"],
  ["smokingAllowed", "smoking allowed", "no smoking"],
  ["partiesAllowed", "parties allowed", "no parties or events"],
  ["suitableForChildren", "suitable for children", "not suitable for children"],
];

function rulesLine(rules) {
  if (!rules) return null;
  const parts = RULE_LINES.filter(([k]) => rules[k] !== null && rules[k] !== undefined).map(([k, yes, no]) =>
    rules[k] ? yes : no,
  );
  if (rules.quietHours) parts.push(`quiet hours ${rules.quietHours}`);
  if (rules.minimumAge) parts.push(`minimum age ${rules.minimumAge}`);
  return parts.length ? parts.join(", ") : null;
}

/** Check-in / check-out from what the agent passed: dates, or a date and nights. */
function stayDates({ checkIn, checkOut, nights }) {
  const from = parseDate(checkIn);
  if (!from) {
    throw toolError("BAD_INPUT", "Pass checkIn as a date, YYYY-MM-DD (e.g. 2026-03-14).", {
      details: { field: "checkIn" },
    });
  }
  let to = parseDate(checkOut);
  if (!to && Number.isInteger(nights) && nights > 0) to = addDays(from, nights);
  if (!to) {
    throw toolError("BAD_INPUT", "Pass checkOut (YYYY-MM-DD) or the number of nights.", {
      details: { field: "checkOut" },
    });
  }
  const count = daysBetween(from, to);
  if (count < 1) throw toolError("BAD_INPUT", "checkOut must be after checkIn.", { details: { field: "checkOut" } });
  if (count > MAX_NIGHTS) {
    throw toolError("BAD_INPUT", `Stays of more than ${MAX_NIGHTS} nights need the team; hand off instead.`, {
      details: { field: "checkOut" },
    });
  }
  return { from, to, count };
}

const blocked = (day) => Object.values(day?.blocks || {}).some(Boolean);

/** Rate plans the quote can be booked on, cheapest first. */
function quoteOptions(quote) {
  const plans = quote?.rates?.ratePlans || [];
  return plans
    .filter((p) => !p.notApplicable || !Object.values(p.notApplicable).some(Boolean))
    .map((p) => {
      const money = p.money?.money || {};
      const subTotal = Number(money.subTotalPrice);
      const taxes = Number(money.totalTaxes || 0);
      return {
        ratePlan: p.ratePlan?.name || "Standard",
        cancellationPolicy: p.ratePlan?.cancellationPolicy || null,
        total: Number.isFinite(subTotal) ? round2(subTotal + taxes) : null,
        currency: money.currency || p.days?.[0]?.currency || null,
        breakdown: (money.invoiceItems || [])
          .filter((i) => Number(i.amount) !== 0)
          .map((i) => ({ item: i.title, amount: round2(i.amount) })),
      };
    })
    .filter((o) => o.total !== null)
    .sort((a, b) => a.total - b.total);
}

function registerListingTools(server) {
  server.registerTool(
    "guesty_get_listing_info",
    {
      description:
        "Answer questions about a property: description, rooms, how many it sleeps, amenities " +
        "(wifi, parking, pool…), house rules (pets, smoking, parties, quiet hours), check-in and " +
        "check-out times, minimum stay, cancellation policy and the nightly base price. Safe for " +
        "anyone: it never returns the street address or entry instructions.",
      inputSchema: { listing: LISTING },
    },
    async ({ listing }) => {
      try {
        const found = await resolveListing(listing);
        const info = publicListing(found);
        const houseRules = await getHouseRules(found._id);
        const rules = rulesLine(houseRules);
        return ok({
          ...info,
          houseRules,
          summary:
            `${info.title}${info.place ? ` in ${info.place}` : ""}: sleeps ${info.sleeps ?? "?"}, ` +
            `${info.bedrooms ?? "?"} bedroom(s). Check-in from ${info.checkInTime || "?"}, check-out by ` +
            `${info.checkOutTime || "?"}.` +
            (rules ? ` House rules: ${rules}.` : "") +
            (info.amenities.length ? ` Amenities include ${info.amenities.slice(0, 8).join(", ")}.` : ""),
          next:
            "The street address, entry instructions and door code are only for a confirmed guest " +
            "near arrival (guesty_get_check_in_details); share the city only.",
        });
      } catch (err) {
        return toolErrorResult(err);
      }
    },
  );

  server.registerTool(
    "guesty_check_availability",
    {
      description:
        "Check whether a property is free on the guest's dates and what the stay costs (a " +
        "Guesty price quote per rate plan, with cleaning fee and taxes, for a direct booking). " +
        "Without a property, lists the properties free on those dates for that many guests. " +
        "It does not book anything.",
      inputSchema: {
        listing: LISTING,
        checkIn: z.string().describe("Arrival date, YYYY-MM-DD (e.g. 2026-03-14)."),
        checkOut: z.string().optional().describe("Departure date, YYYY-MM-DD. Or pass nights."),
        nights: z.number().int().min(1).max(MAX_NIGHTS).optional().describe("Number of nights, if no checkOut."),
        guests: z.number().int().min(1).max(50).optional().describe("Number of guests (default 1)."),
        pets: z.number().int().min(0).max(10).optional().describe("Number of pets, if any."),
      },
    },
    async ({ listing, checkIn, checkOut, nights, guests, pets }) => {
      try {
        const { from, to, count } = stayDates({ checkIn, checkOut, nights });
        const people = guests || 1;

        if (!String(listing || "").trim()) {
          if (from < todayIn("UTC", new Date(Date.now() - 86400000))) {
            throw toolError("BAD_INPUT", "checkIn is in the past. Ask the guest for their dates.", {
              details: { field: "checkIn" },
            });
          }
          const res = await guestyApi("GET", "/listings", {
            query: {
              available: JSON.stringify({ checkIn: from, checkOut: to, minOccupancy: people }),
              fields: "title nickname accommodates bedrooms address prices",
              limit: MAX_LISTED + 1,
            },
          });
          const free = (res?.results || []).map((l) => ({
            listingId: l._id,
            title: listingName(l),
            place: publicPlace(l),
            sleeps: l.accommodates ?? null,
            bedrooms: l.bedrooms ?? null,
            nightlyFrom:
              l.prices?.basePrice !== undefined ? { amount: l.prices.basePrice, currency: l.prices.currency || null } : null,
          }));
          const listed = free.slice(0, MAX_LISTED);
          return ok({
            checkIn: from,
            checkOut: to,
            nights: count,
            guests: people,
            available: listed,
            more: free.length > MAX_LISTED || undefined,
            summary: listed.length
              ? `${listed.length}${free.length > MAX_LISTED ? "+" : ""} propert${listed.length === 1 ? "y is" : "ies are"} free ` +
                `${formatDay(from)} → ${formatDay(to)} for ${people}: ` +
                listed.map((l) => l.title).join("; ") +
                "."
              : `No property is free ${formatDay(from)} → ${formatDay(to)} for ${people} guest(s).`,
            next: listed.length
              ? "For the exact price of one, call guesty_check_availability again with its listing."
              : "Offer other dates, or a smaller group per property.",
          });
        }

        const found = await resolveListing(listing, AVAILABILITY_FIELDS);
        const title = listingName(found);
        const today = todayIn(found.timezone);
        if (from < today) {
          throw toolError("BAD_INPUT", `checkIn ${from} is in the past at ${title} (today is ${today}).`, {
            details: { field: "checkIn" },
          });
        }
        if (found.accommodates && people > found.accommodates) {
          throw toolError(
            "PRECONDITION",
            `${title} sleeps at most ${found.accommodates}; the guest asked for ${people}. Offer ` +
              "another property (call this tool without a listing to see what is free).",
            { details: { reason: "TOO_MANY_GUESTS", sleeps: found.accommodates } },
          );
        }

        const cal = await guestyApi(
          "GET",
          `/availability-pricing/api/calendar/listings/minified/${encodeURIComponent(found._id)}`,
          { query: { startDate: from, endDate: to } },
        );
        const days = cal?.days?.calendar || [];
        const byDate = new Map(days.map((d) => [d.date, d]));
        const stayNights = Array.from({ length: count }, (_, i) => addDays(from, i));
        const takenNights = stayNights.filter((date) => !byDate.has(date) || blocked(byDate.get(date)));
        const first = byDate.get(from);
        const minNights = first?.minNights ?? found.terms?.minNights ?? null;
        const problems = [];
        if (takenNights.length) problems.push(`not available on ${takenNights.map(formatDay).join(", ")}`);
        if (first?.cta) problems.push(`no arrivals on ${formatDay(from)}`);
        if (byDate.get(to)?.ctd) problems.push(`no departures on ${formatDay(to)}`);
        if (minNights && count < minNights) problems.push(`minimum stay is ${minNights} nights from that date`);

        if (problems.length) {
          return ok({
            listingId: found._id,
            title,
            checkIn: from,
            checkOut: to,
            nights: count,
            available: false,
            takenNights,
            minNights,
            summary: `${title} is not bookable ${formatDay(from)} → ${formatDay(to)}: ${problems.join("; ")}.`,
            next: "Offer other dates, or call this tool without a listing to see which properties are free.",
          });
        }

        let quote;
        try {
          quote = await guestyApi("POST", "/quotes", {
            body: {
              listingId: found._id,
              checkInDateLocalized: from,
              checkOutDateLocalized: to,
              guestsCount: people,
              numberOfGuests: { numberOfAdults: people, numberOfChildren: 0, numberOfInfants: 0, numberOfPets: pets || 0 },
              source: "OAPI",
              ignoreCalendar: false,
              ignoreTerms: false,
              ignoreBlocks: false,
            },
          });
        } catch (err) {
          if (err?.status >= 400 && err?.status < 500 && err?.status !== 429) {
            throw toolError(
              "PRECONDITION",
              `Guesty would not quote ${title} for ${formatDay(from)} → ${formatDay(to)} ` +
                `(${err.message.replace(/^Guesty refused: /, "")}). The dates are probably blocked by ` +
                "the property's rules; offer other dates or hand off to the team.",
              { details: { reason: "NOT_QUOTABLE" } },
            );
          }
          throw err;
        }
        const options = quoteOptions(quote);
        const nightly = stayNights.map((date) => byDate.get(date)?.price).filter((p) => Number.isFinite(p));
        const best = options[0];
        return ok({
          listingId: found._id,
          title,
          checkIn: from,
          checkOut: to,
          nights: count,
          guests: people,
          available: true,
          options,
          quoteId: quote?._id || null,
          quoteExpiresAt: quote?.expiresAt || null,
          nightlyRates: nightly.length ? { min: Math.min(...nightly), max: Math.max(...nightly) } : null,
          summary: best
            ? `${title} is free ${formatDay(from)} → ${formatDay(to)} (${count} nights, ${people} guest(s)). ` +
              `Total ${formatMoney(best.total, best.currency)} on the ${best.ratePlan} rate` +
              `${best.cancellationPolicy ? ` (${best.cancellationPolicy} cancellation)` : ""}.`
            : `${title} is free ${formatDay(from)} → ${formatDay(to)}, but Guesty returned no bookable rate.`,
          next:
            "Prices are for booking directly with the host; Airbnb or Booking.com may show " +
            "different prices. This did not book or hold the dates.",
        });
      } catch (err) {
        return toolErrorResult(err);
      }
    },
  );
}

module.exports = { registerListingTools, quoteOptions };
