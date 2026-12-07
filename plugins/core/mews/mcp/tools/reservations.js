/**
 * Reservation tools: find one reservation by its confirmation number (gated on the guest's
 * last name / email / phone), and list a verified guest's upcoming stays.
 *
 *   mews_find_reservation          reservations/getAll (Numbers, then ChannelNumbers)
 *                                  + customers/getAll + room type, rate + balance
 *   mews_list_guest_reservations   customers/getAll (Emails) → reservations/getAll (AccountIds)
 *
 * No property-wide browsing: a guest-facing agent sees only reservations whose owner matched.
 */

const { z } = require("zod");
const { callerIdentity, verifiedEmail, SHOPPER_EMAIL_HINT, SHOPPER_PHONE_HINT } = require("@hay/plugin-sdk/identity");
const { mews, mewsAll } = require("../lib/client");
const { ok, fail, toolError, READ } = require("../lib/format");
const {
  getEnterprise,
  timeZoneOf,
  defaultCurrency,
  getStayService,
  stayTimes,
  getRoomTypes,
  getRates,
} = require("../lib/property");
const {
  RESERVATIONS_OP,
  resolveReservationsFor,
  getBalance,
  summarizeReservation,
} = require("../lib/reservations");

const MAX_RESERVATIONS = 5;
const ACTIVE_STATES = ["Inquired", "Requested", "Optional", "Confirmed", "Started"];

const RESERVATION_REF = {
  reservation_number: z
    .string()
    .min(1)
    .describe('Confirmation number from the guest\'s Mews confirmation email, e.g. "4821", or the booking reference of the travel site they booked on.'),
  last_name: z.string().optional().describe('Last name the reservation is under, as the guest gave it, e.g. "Smith".'),
  email: z.string().optional().describe("Email the guest gave you for this reservation."),
  phone: z.string().optional().describe("Phone the guest gave you for this reservation."),
};

/** Context to summarise reservations of any service of the property. */
async function summaryContext(serviceIds) {
  const [enterprise, stayService] = await Promise.all([getEnterprise(), getStayService()]);
  const unique = [...new Set(serviceIds)];
  const lookups = await Promise.all(unique.map(async (id) => [id, await getRoomTypes(id), await getRates(id)]));
  const byService = new Map(lookups.map(([id, roomTypes, rates]) => [id, { roomTypes, rates }]));
  return {
    enterprise,
    timeZone: timeZoneOf(enterprise),
    currency: defaultCurrency(enterprise),
    forService(id) {
      return { ...byService.get(id), times: id === stayService.Id ? stayTimes(stayService) : null };
    },
  };
}

function registerReservationTools(server) {
  server.registerTool(
    "mews_find_reservation",
    {
      description:
        "Find a guest's reservation by its confirmation number (or the travel site's booking " +
        "reference) and return arrival and departure dates, check-in/out times, state and what it " +
        "means, room type, rate, guest count and the balance (charges, payments, amount due). " +
        "Pass the last name, email or phone the guest gave unless they are already verified: " +
        "nothing is returned until it matches the reservation.",
      inputSchema: RESERVATION_REF,
      annotations: READ,
    },
    async (args, extra) => {
      try {
        const allowed = (await resolveReservationsFor(args, extra)).slice(0, MAX_RESERVATIONS);
        const ctx = await summaryContext(allowed.map((a) => a.reservation.ServiceId));
        const reservations = await Promise.all(
          allowed.map(async ({ reservation, customer }) =>
            summarizeReservation(reservation, {
              customer,
              timeZone: ctx.timeZone,
              ...ctx.forService(reservation.ServiceId),
              balance: await getBalance(reservation.Id, ctx.currency),
            }),
          ),
        );
        const first = reservations[0];
        return ok({
          reservations,
          summary:
            reservations.length === 1
              ? `Reservation ${first.number}: ${first.stateMeaning || first.state} ` +
                `${first.arrival} to ${first.departure} (${first.nights} nights), ${first.roomType || "room"}, ` +
                `${first.guests} guest(s). Amount due: ${first.balance?.balanceDue ?? "unknown"} ${first.balance?.currency ?? ""}`.trim() +
                "."
              : `${reservations.length} reservations share this reference; describe each to the guest.`,
          next:
            "To pass a request to the hotel team about this stay (late check-in, extra bed, " +
            "invoice), call mews_add_staff_note with the same reservation number.",
        });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "mews_list_guest_reservations",
    {
      description:
        "List the verified guest's current and upcoming reservations at this property (number, " +
        "dates, state, room type), newest arrival last. Use it when the guest does not have their " +
        "confirmation number; then open one with mews_find_reservation.",
      inputSchema: {
        email: z.string().optional().describe(SHOPPER_EMAIL_HINT),
        phone: z.string().optional().describe(SHOPPER_PHONE_HINT),
      },
      annotations: READ,
    },
    async (args, extra) => {
      try {
        const email = verifiedEmail(callerIdentity(extra), args.email);
        if (!email) {
          throw toolError("BAD_INPUT", "Pass the guest's email to look their reservations up.");
        }
        const customers = await mewsAll(
          "customers/getAll",
          { Emails: [email.trim()], Extent: { Customers: true, Addresses: false } },
          "Customers",
          { max: 20 },
        );
        if (!customers.length) {
          throw toolError(
            "NOT_FOUND",
            "No guest profile with this email at this property. Ask for the confirmation number " +
              "and use mews_find_reservation, or check the email the booking was made with.",
          );
        }
        const data = await mews(RESERVATIONS_OP, {
          AccountIds: customers.map((c) => c.Id),
          States: ACTIVE_STATES,
          Limitation: { Count: 100 },
        });
        const now = Date.now();
        const current = (data?.Reservations || []).filter(
          (r) => Date.parse(r.ScheduledEndUtc || r.EndUtc) >= now - 86400000,
        );
        const ctx = await summaryContext(current.map((r) => r.ServiceId));
        const byId = new Map(customers.map((c) => [c.Id, c]));
        const reservations = current
          .sort((a, b) => String(a.ScheduledStartUtc).localeCompare(String(b.ScheduledStartUtc)))
          .slice(0, 10)
          .map((r) => {
            const s = summarizeReservation(r, { customer: byId.get(r.AccountId), timeZone: ctx.timeZone, ...ctx.forService(r.ServiceId) });
            return {
              number: s.number,
              state: s.state,
              stateMeaning: s.stateMeaning,
              arrival: s.arrival,
              departure: s.departure,
              nights: s.nights,
              roomType: s.roomType,
              guests: s.guests,
            };
          });
        return ok({
          reservations,
          total: current.length,
          summary: reservations.length
            ? `${current.length} current or upcoming reservation(s); the next arrives ${reservations[0].arrival}.`
            : "No current or upcoming reservations for this guest.",
        });
      } catch (err) {
        return fail(err);
      }
    },
  );
}

module.exports = { registerReservationTools };
