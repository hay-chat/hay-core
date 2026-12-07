/**
 * Write tools: hand a guest's request to the hotel team, and file a booking request.
 *
 *   mews_add_staff_note     tasks/add (linked to the reservation when one is given)
 *     https://docs.mews.com/connector-api/operations/tasks#add-task
 *   mews_request_booking    customers/getAll (Emails) → customers/add when new →
 *                           reservations/add with State "Enquired", no confirmation email
 *     https://docs.mews.com/connector-api/operations/customers#add-customer
 *     https://docs.mews.com/connector-api/operations/reservations#add-reservations
 *
 * A booking request is an enquiry: it holds no room, takes no payment and sends the guest
 * nothing. The hotel team confirms or declines it in Mews. Even so it creates a reservation
 * and possibly a guest profile, so it is classified `destructive` and always waits for a
 * person's approval in Hay.chat before it runs (see ../tool-risk.js).
 */

const { z } = require("zod");
const { callerIdentity } = require("@hay/plugin-sdk/identity");
const { mews, mewsAll } = require("../lib/client");
const { ok, fail, toolError, fold, money, localMidnightUtc, parseDate, WRITE } = require("../lib/format");
const {
  getEnterprise,
  timeZoneOf,
  getStayService,
  stayInterval,
  getRoomTypes,
  getPublicRates,
  getAgeCategories,
  matchRoomType,
} = require("../lib/property");
const { resolveReservationsFor } = require("../lib/reservations");
const { parseStay, freeRooms, ratePrices } = require("../lib/stays");
const { STAY_INPUT } = require("./property");

const NOTE_TITLE_MAX = 120;
const NOTE_TEXT_MAX = 2000;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Deadline for a staff task: the given local date/time, or one hour from now. */
function deadlineUtc(due, timeZone, now = Date.now()) {
  if (!due) return new Date(now + 60 * 60 * 1000).toISOString();
  const date = parseDate(due, timeZone, "due", now);
  const time = String(due).match(/T?(\d{2}):(\d{2})/);
  const minutes = time && String(due).length > 10 ? Number(time[1]) * 60 + Number(time[2]) : 9 * 60;
  const at = localMidnightUtc(date, timeZone) + minutes * 60000;
  return new Date(Math.max(at, now + 15 * 60 * 1000)).toISOString();
}

function clip(text, max) {
  const s = String(text || "").trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** Choose the rate to book: the one the guest named, else the default public rate. */
function pickRate(rates, wanted) {
  if (!rates.length) {
    throw toolError("PRECONDITION", "This hotel has no public rate to book online. Hand off to the hotel team.");
  }
  if (!wanted) return rates[0];
  const key = fold(wanted);
  const matches = rates.filter((r) => fold(r.name) === key || r.id === wanted);
  const partial = matches.length ? matches : rates.filter((r) => fold(r.name).includes(key));
  if (partial.length === 1) return partial[0];
  throw toolError(
    "BAD_INPUT",
    partial.length
      ? `"${wanted}" matches several rates (${partial.map((r) => r.name).join(", ")}). Ask the guest which one.`
      : `No public rate called "${wanted}". Rates: ${rates.map((r) => r.name).join(", ")}.`,
    { details: { matches: (partial.length ? partial : rates).map((r) => r.name) } },
  );
}

/**
 * The guest profile to book under: an existing one with this email (its last name must match),
 * otherwise a new one. Never overwrites an existing profile, and the answer does not say
 * whether a profile existed (that would tell a stranger who stays at the hotel).
 */
async function guestProfile(args) {
  const email = args.email.trim();
  const existing = await mewsAll(
    "customers/getAll",
    { Emails: [email], Extent: { Customers: true, Addresses: false } },
    "Customers",
    { max: 5 },
  );
  if (existing.length) {
    const match = existing.find((c) => fold(c.LastName) === fold(args.last_name));
    if (!match) {
      throw toolError(
        "PRECONDITION",
        "This booking request cannot be filed automatically. Tell the guest the hotel team will " +
          "take it from here and hand off with the dates, room type and guest details.",
        { details: { reason: "NEEDS_TEAM" } },
      );
    }
    return { id: match.Id, created: false };
  }
  const added = await mews(
    "customers/add",
    {
      FirstName: args.first_name?.trim() || undefined,
      LastName: args.last_name.trim(),
      Email: email,
      Phone: args.phone?.trim() || undefined,
      OverwriteExisting: false,
    },
    { write: true },
  );
  if (!added?.Id) throw toolError("OUTCOME_UNKNOWN", "Mews did not return the new guest profile. Check in Mews before retrying.");
  return { id: added.Id, created: true };
}

function registerRequestTools(server) {
  server.registerTool(
    "mews_add_staff_note",
    {
      description:
        "Pass a guest's request or message to the hotel team as a task in Mews (late arrival, " +
        "extra bed, invoice request, complaint, special occasion). With a reservation number the " +
        "task is linked to that reservation (pass the guest's last name or email unless verified). " +
        "The team sees it in Mews; nothing is promised to the guest.",
      inputSchema: {
        message: z.string().min(3).describe("What the hotel team should know or do, in the guest's words plus context."),
        title: z.string().optional().describe('Short task title, e.g. "Late check-in around 23:00".'),
        reservation_number: z.string().optional().describe("The guest's reservation confirmation number, if the request is about a stay."),
        last_name: z.string().optional().describe("Last name the reservation is under (needed with reservation_number)."),
        email: z.string().optional().describe("Guest's email: checked against the reservation, and added to the task so staff can reply."),
        phone: z.string().optional().describe("Guest's phone, for the same purposes as email."),
        guest_name: z.string().optional().describe("Guest's name, when there is no reservation."),
        due: z.string().optional().describe('When staff should act by, in hotel time, e.g. "2026-12-20" or "2026-12-20T18:00". Default: within the hour.'),
      },
      annotations: WRITE,
    },
    async (args, extra) => {
      try {
        const enterprise = await getEnterprise();
        let reservation = null;
        if (args.reservation_number) {
          [{ reservation }] = await resolveReservationsFor(args, extra);
        }
        const title = clip(
          args.title || (reservation ? `Guest request, reservation ${reservation.Number}` : "Guest request"),
          NOTE_TITLE_MAX,
        );
        const contact = [args.guest_name, args.email, args.phone].filter((x) => x && String(x).trim()).join(" · ");
        const unverified = callerIdentity(extra).trust === "none";
        const description = clip(
          [
            args.message,
            contact ? `Guest contact: ${contact}` : null,
            "Filed by the AI support agent from a guest conversation." +
              (unverified ? " Identity not verified: the name and contact details were typed in the chat." : ""),
          ]
            .filter(Boolean)
            .join("\n\n"),
          NOTE_TEXT_MAX,
        );
        const data = await mews(
          "tasks/add",
          {
            Name: title,
            Description: description,
            DeadlineUtc: deadlineUtc(args.due, timeZoneOf(enterprise)),
            ...(reservation ? { ServiceOrderId: reservation.Id } : {}),
          },
          { write: true },
        );
        return ok({
          taskId: data?.TaskId ?? null,
          reservationNumber: reservation?.Number ?? null,
          summary: reservation
            ? `Passed to the hotel team as a task on reservation ${reservation.Number}.`
            : "Passed to the hotel team as a task.",
          next: "Tell the guest the hotel team has the request; do not promise the outcome.",
        });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "mews_request_booking",
    {
      description:
        "File a booking request (an unconfirmed enquiry) in Mews for the guest's dates, room type " +
        "and party, after re-checking that a room is free for every night. It holds no room, takes " +
        "no payment and sends no confirmation: the hotel team confirms or declines it and contacts " +
        "the guest. Always needs a person's approval in Hay.chat. Check availability with " +
        "mews_check_availability and confirm the details with the guest first.",
      inputSchema: {
        ...STAY_INPUT,
        room_type: z.string().describe('Room type the guest chose, as named by mews_check_availability, e.g. "Double Room".'),
        rate: z.string().optional().describe("Rate the guest chose (from mews_check_availability). Default: the hotel's default public rate."),
        first_name: z.string().optional().describe("Guest's first name."),
        last_name: z.string().min(1).describe("Guest's last name."),
        email: z.string().describe("Guest's email, so the hotel can confirm the booking."),
        phone: z.string().optional().describe("Guest's phone."),
        notes: z.string().optional().describe('Anything the hotel should know, e.g. "arriving late, cot needed".'),
      },
      annotations: WRITE,
    },
    async (args) => {
      try {
        if (!EMAIL.test(String(args.email).trim())) {
          throw toolError("BAD_INPUT", `"${args.email}" is not an email address. Ask the guest for it again.`);
        }
        const [enterprise, service] = await Promise.all([getEnterprise(), getStayService()]);
        const stay = parseStay(args, enterprise);
        const [roomTypes, rates, ages] = await Promise.all([
          getRoomTypes(service.Id),
          getPublicRates(service.Id),
          getAgeCategories(service.Id),
        ]);
        const roomType = matchRoomType(roomTypes, args.room_type);
        const rate = pickRate(rates, args.rate);
        const guests = stay.adults + stay.children;
        if (roomType.capacity !== null && roomType.capacity + (roomType.extraCapacity || 0) < guests) {
          throw toolError(
            "PRECONDITION",
            `${roomType.name} fits at most ${roomType.capacity + (roomType.extraCapacity || 0)} guests. ` +
              "Offer a larger room type or two rooms (the hotel team can arrange the second).",
          );
        }
        if (!ages.adult || (stay.children > 0 && !ages.child)) {
          throw toolError(
            "PRECONDITION",
            "This hotel's Mews setup has no " + (ages.adult ? "child" : "adult") + " guest category, so " +
              "the request cannot be filed automatically. Hand off to the hotel team.",
          );
        }

        const [free, prices] = await Promise.all([freeRooms(service.Id, stay), ratePrices(rate.id, stay)]);
        if ((free.get(roomType.id) ?? 0) < 1) {
          throw toolError(
            "PRECONDITION",
            `${roomType.name} is not free for every night from ${stay.arrival} to ${stay.departure}. ` +
              "Call mews_check_availability for other room types or dates.",
          );
        }
        const price = prices.get(roomType.id);
        if (!price) {
          throw toolError(
            "PRECONDITION",
            `The ${rate.name} rate has no price for ${roomType.name} on these dates. Offer another rate or room type.`,
          );
        }

        const profile = await guestProfile(args);
        const { startUtc, endUtc } = stayInterval(service, stay.arrival, stay.departure, stay.timeZone);
        const personCounts = [{ AgeCategoryId: ages.adult.Id, Count: stay.adults }];
        if (stay.children > 0) personCounts.push({ AgeCategoryId: ages.child.Id, Count: stay.children });
        const notes = clip(
          ["Booking request taken by the AI support agent; not confirmed with the guest yet.", args.notes]
            .filter(Boolean)
            .join(" "),
          NOTE_TEXT_MAX,
        );
        const added = await mews(
          "reservations/add",
          {
            ServiceId: service.Id,
            SendConfirmationEmail: false,
            CheckOverbooking: true,
            CheckRateApplicability: true,
            Reservations: [
              {
                Identifier: "1",
                State: "Enquired",
                StartUtc: startUtc,
                EndUtc: endUtc,
                CustomerId: profile.id,
                RequestedCategoryId: roomType.id,
                RateId: rate.id,
                PersonCounts: personCounts,
                Notes: notes,
              },
            ],
          },
          { write: true },
        );
        const created = added?.Reservations?.[0]?.Reservation;
        if (!created) {
          throw toolError("OUTCOME_UNKNOWN", "Mews did not return the new reservation. Check in Mews before retrying.");
        }
        const showNet = enterprise.Pricing === "Net";
        const total = money(showNet ? price.net : price.gross);
        return ok({
          requestNumber: created.Number ?? null,
          state: "Enquired",
          arrival: stay.arrival,
          departure: stay.departure,
          nights: stay.nights,
          roomType: roomType.name,
          rate: rate.name,
          guests,
          quotedTotal: total,
          currency: price.currency,
          taxes: showNet ? "excluded" : "included",
          summary:
            `Booking request ${created.Number} filed for ${stay.arrival} to ${stay.departure} ` +
            `(${stay.nights} nights), ${roomType.name}, ${rate.name}, quoted ${total} ${price.currency}. ` +
            `The hotel team confirms it with the guest at ${args.email.trim()}.`,
          next:
            "Tell the guest this is a request, not a confirmed booking: no room is held and nothing " +
            "is charged until the hotel confirms.",
        });
      } catch (err) {
        return fail(err);
      }
    },
  );
}

module.exports = { registerRequestTools, deadlineUtc, pickRate };
