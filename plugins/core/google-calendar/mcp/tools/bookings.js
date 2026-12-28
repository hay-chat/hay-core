/**
 * Booking steps of the scheduling playbook (names follow the Cal.com plugin).
 *
 *   create_booking      calendarList → freeBusy re-check → POST event (sendUpdates=all)
 *   list_bookings       events.list filtered on this plugin's private tags
 *   get_booking         GET event → tag + owner check
 *   reschedule_booking  GET event → owner check → events.list re-check → PATCH start/end
 *   cancel_booking      GET event → owner check → DELETE (sendUpdates=all)
 *
 * Only events this plugin created (private extended property hayBooking=1) can
 * be read, moved or cancelled, and only for the verified customer they belong
 * to (or the business's own team in the playground). Booking a new appointment
 * needs no verification: it only invites the email the customer gives.
 *
 * @see https://developers.google.com/workspace/calendar/api/v3/reference/events/insert
 * @see https://developers.google.com/workspace/calendar/api/v3/reference/events/patch
 * @see https://developers.google.com/workspace/calendar/api/v3/reference/events/delete
 * @see https://developers.google.com/workspace/calendar/api/guides/create-events#conferencing
 */

const { randomUUID } = require("node:crypto");
const { z } = require("zod");
const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { sameEmail } = require("@hay/plugin-sdk/identity");
const { gcal } = require("../lib/client");
const {
  handle,
  cleanEmail,
  customerFor,
  assertOwner,
  callerIdentity,
  NOT_VERIFIED,
} = require("../lib/respond");
const { readSettings } = require("../lib/settings");
const {
  bookableCalendars,
  pickCalendar,
  assertBookable,
  ownersOf,
  shapeBooking,
  bookingTags,
  findBookings,
  getBooking,
  meetLinkOf,
} = require("../lib/calendar");
const { parseInstant, validTimeZone } = require("../lib/time");
const { takeBookingSlot } = require("../lib/booking-cap");

const MAX_LISTED = 20;
const MAX_NAME = 80;
const MAX_NOTES = 500;
const LINK_OR_BREAK = /https?:\/\/|www\.|[\r\n]/i;
const LINKS = /\b(?:https?:\/\/|www\.)\S+/gi;

const CALENDAR = z
  .string()
  .optional()
  .describe(
    "Which bookable calendar (name or id from list_event_types). Leave out when there is only one.",
  );
const START = z
  .string()
  .describe(
    'The slot\'s exact `start` from get_available_slots (e.g. "2026-12-10T17:00:00Z"). A local ' +
      'time without offset ("2026-12-10 14:00") is read in the business\'s time zone.',
  );
const BOOKING_UID = z
  .string()
  .optional()
  .describe(
    "The appointment's bookingUid from list_bookings. Leave out when the verified customer has only one upcoming appointment.",
  );
const CUSTOMER_TZ = z
  .string()
  .optional()
  .describe("The customer's IANA time zone, to also show the time in their zone.");

const enc = (id) => encodeURIComponent(id);

/** The appointment to change: by id, or the verified customer's only upcoming one. */
async function resolveBooking(extra, calendars, bookingUid) {
  if (bookingUid && String(bookingUid).trim()) {
    const found = await getBooking(calendars, bookingUid);
    assertOwner(extra, ownersOf(found.event));
    return found;
  }
  const identity = callerIdentity(extra);
  if (identity.trust === "none") throw toolError("PRECONDITION", NOT_VERIFIED);
  if (identity.trust === "staff") {
    throw toolError("BAD_INPUT", "Pass the bookingUid (find it with list_bookings).", {
      details: { field: "bookingUid" },
    });
  }
  const who = customerFor(extra);
  const upcoming = await findBookings(calendars, who);
  if (upcoming.length === 1) return upcoming[0];
  if (upcoming.length === 0) {
    throw toolError(
      "NOT_FOUND",
      "This customer has no upcoming appointment booked through this assistant. If they booked " +
        "another way, hand the conversation to the team.",
    );
  }
  throw toolError(
    "BAD_INPUT",
    `The customer has ${upcoming.length} upcoming appointments. Ask which one and pass its bookingUid.`,
    {
      details: {
        field: "bookingUid",
        matches: upcoming
          .slice(0, MAX_LISTED)
          .map(({ event, calendar }) => shapeBooking(event, calendar)),
      },
    },
  );
}

function assertUpcoming(event, calendar, verb) {
  const start = new Date(event.start?.dateTime || event.start?.date);
  if (!(start > new Date())) {
    throw toolError(
      "PRECONDITION",
      `That appointment (${shapeBooking(event, calendar).when}) has already started or passed, so ` +
        `it cannot be ${verb}. Offer to book a new one.`,
    );
  }
}

function registerBookingTools(server) {
  server.tool(
    "create_booking",
    "Book an appointment in the business's Google Calendar for the customer (WRITE). Pass the " +
      "exact `start` of a slot from get_available_slots, and the customer's name and email; " +
      "confirm them with the customer first. The tool re-checks the time is still free right " +
      "before booking, adds the customer as a guest and Google emails them the invitation" +
      " (with a Google Meet link when the business turned that on). If the time was taken " +
      "meanwhile it books nothing and returns the free times that day.",
    {
      calendar: CALENDAR,
      start: START,
      attendeeName: z.string().describe("The customer's full name."),
      attendeeEmail: z
        .string()
        .optional()
        .describe(
          "The customer's email; Google sends the invitation there. Leave out to use the verified customer's email.",
        ),
      attendeeTimeZone: CUSTOMER_TZ,
      attendeePhoneNumber: z
        .string()
        .optional()
        .describe(
          "The customer's phone, if given. Lets them find the appointment later from a phone-verified chat.",
        ),
      notes: z
        .string()
        .optional()
        .describe(
          "What the appointment is about, in the customer's words. Shown in the event, which the customer sees.",
        ),
    },
    handle(async (args, extra) => {
      const identity = callerIdentity(extra);
      const name = String(args.attendeeName ?? "").trim();
      if (!name) {
        throw toolError("BAD_INPUT", "Ask the customer for their name.", {
          details: { field: "attendeeName" },
        });
      }
      // The name goes into the invitation Google sends.
      if (identity.trust !== "staff" && (name.length > MAX_NAME || LINK_OR_BREAK.test(name))) {
        throw toolError(
          "BAD_INPUT",
          `Pass only the customer's name, up to ${MAX_NAME} characters, without links or line breaks.`,
          { details: { field: "attendeeName" } },
        );
      }
      const rawEmail =
        args.attendeeEmail || (identity.trust === "verified" ? identity.email : null);
      if (!rawEmail) {
        throw toolError(
          "BAD_INPUT",
          "Ask the customer for their email: Google sends the invitation there.",
          {
            details: { field: "attendeeEmail" },
          },
        );
      }
      const email = cleanEmail(rawEmail);
      const ownInvite =
        identity.trust === "staff" ||
        (identity.trust === "verified" && sameEmail(identity.email, email));
      const phone = (
        args.attendeePhoneNumber ||
        (identity.trust === "verified" ? identity.phone : "") ||
        ""
      ).trim();

      const settings = readSettings();
      const calendar = pickCalendar(await bookableCalendars(settings), args.calendar);
      const tz = calendar.timeZone;
      const start = parseInstant(args.start, tz);
      // Fresh freeBusy right before the insert: the slot may have gone since it was offered.
      const slot = await assertBookable(calendar, settings, start);

      let notes = String(args.notes ?? "").trim().slice(0, MAX_NOTES);
      if (!ownInvite) notes = notes.replace(LINKS, "[link removed]");
      const body = {
        summary: `${settings.eventTitle} with ${name}`,
        description: [
          `Booked by the Hay.chat assistant for ${name} (${email}${phone ? `, ${phone}` : ""}).`,
          notes ? `\n${notes}` : "",
        ].join(""),
        start: { dateTime: slot.start.toISOString(), timeZone: tz },
        end: { dateTime: slot.end.toISOString(), timeZone: tz },
        attendees: [{ email, displayName: name }],
        extendedProperties: { private: bookingTags(email, phone) },
      };
      if (settings.addMeet) {
        body.conferenceData = {
          createRequest: {
            requestId: randomUUID(),
            conferenceSolutionKey: { type: "hangoutsMeet" },
          },
        };
      }
      // Anyone may book (it runs without approval), so cap bookings per email and per hour.
      takeBookingSlot(identity, [email], undefined, ownInvite);
      const event = await gcal("POST", `/calendars/${enc(calendar.ref)}/events`, {
        query: { sendUpdates: "all", conferenceDataVersion: settings.addMeet ? 1 : undefined },
        body,
      });

      const booking = shapeBooking(event, calendar, validTimeZone(args.attendeeTimeZone));
      const meet = meetLinkOf(event);
      return {
        booking,
        summary:
          `Booked ${settings.eventTitle.toLowerCase()} for ${name} on ${booking.when}` +
          `${booking.whenForCustomer ? ` (${booking.whenForCustomer} for the customer)` : ""}. ` +
          `Google emailed the invitation to ${email}.` +
          (settings.addMeet
            ? meet
              ? ` Google Meet link: ${meet}.`
              : " The Google Meet link is in the invitation."
            : ""),
        next: "Keep the bookingUid to reschedule or cancel later.",
      };
    }),
  );

  server.tool(
    "list_bookings",
    "List the verified customer's appointments booked through this assistant (READ): upcoming " +
      "by default, or past (last 90 days). Use it to answer 'when is my appointment?' and to " +
      "find the bookingUid before rescheduling or cancelling. Other events in the business's " +
      "calendar are never returned.",
    {
      attendeeEmail: z
        .string()
        .optional()
        .describe(
          "Leave out: the verified customer's email is used. Only the business's team (playground) can look up another email.",
        ),
      attendeePhoneNumber: z
        .string()
        .optional()
        .describe("Team only: look up by the phone given at booking."),
      status: z.string().optional().describe('"upcoming" (default) or "past".'),
      timeZone: CUSTOMER_TZ,
    },
    handle(async (args, extra) => {
      const when = /past|previous|old|passad|anterior/i.test(String(args.status ?? ""))
        ? "past"
        : "upcoming";
      const who = customerFor(extra, {
        email: args.attendeeEmail,
        phone: args.attendeePhoneNumber,
      });
      const settings = readSettings();
      const calendars = await bookableCalendars(settings);
      const found = await findBookings(calendars, who, { when });
      const customerTz = validTimeZone(args.timeZone);
      const bookings = found
        .slice(0, MAX_LISTED)
        .map(({ event, calendar }) => shapeBooking(event, calendar, customerTz));
      const summary = bookings.length
        ? `${found.length} ${when} appointment(s): ${bookings
            .slice(0, 5)
            .map((b) => b.when)
            .join("; ")}.`
        : `No ${when} appointments booked through this assistant for this customer.`;
      return {
        status: when,
        bookings,
        ...(found.length > MAX_LISTED ? { truncated: true } : {}),
        summary,
      };
    }),
  );

  server.tool(
    "get_booking",
    "Get one of the customer's appointments by its bookingUid (READ): time, calendar, whether " +
      "they accepted the invitation, and the Google Meet link if any.",
    {
      bookingUid: z.string().describe("The bookingUid from list_bookings or create_booking."),
      timeZone: CUSTOMER_TZ,
    },
    handle(async (args, extra) => {
      const settings = readSettings();
      const { event, calendar } = await getBooking(
        await bookableCalendars(settings),
        args.bookingUid,
      );
      assertOwner(extra, ownersOf(event));
      const booking = shapeBooking(event, calendar, validTimeZone(args.timeZone));
      return { booking, summary: `${settings.eventTitle} on ${booking.when} (${booking.status}).` };
    }),
  );

  server.tool(
    "reschedule_booking",
    "Move the verified customer's appointment to a new time (WRITE). Pass the new slot's exact " +
      "`start` from get_available_slots; confirm with the customer first. The tool checks the " +
      "new time is free (its own old time does not count as busy), then moves the event and " +
      "Google emails the customer the update. The Meet link stays the same.",
    {
      bookingUid: BOOKING_UID,
      start: START,
      reschedulingReason: z
        .string()
        .optional()
        .describe("Optional reason, added to the event description."),
      timeZone: CUSTOMER_TZ,
    },
    handle(async (args, extra) => {
      const settings = readSettings();
      const calendars = await bookableCalendars(settings);
      const { event, calendar } = await resolveBooking(extra, calendars, args.bookingUid);
      assertUpcoming(event, calendar, "moved");
      const before = shapeBooking(event, calendar);
      const start = parseInstant(args.start, calendar.timeZone);
      if (start.getTime() === new Date(before.start).getTime()) {
        throw toolError(
          "PRECONDITION",
          `The appointment is already at ${before.when}. Nothing to change.`,
        );
      }
      const slot = await assertBookable(calendar, settings, start, { excludeEventId: event.id });

      const body = {
        start: { dateTime: slot.start.toISOString(), timeZone: calendar.timeZone },
        end: { dateTime: slot.end.toISOString(), timeZone: calendar.timeZone },
      };
      const reason = String(args.reschedulingReason ?? "").trim();
      if (reason) body.description = `${event.description || ""}\n\nRescheduled: ${reason}`.trim();
      const updated = await gcal(
        "PATCH",
        `/calendars/${enc(calendar.ref)}/events/${enc(event.id)}`,
        { query: { sendUpdates: "all" }, body },
      );
      const booking = shapeBooking(updated, calendar, validTimeZone(args.timeZone));
      return {
        booking,
        summary:
          `Moved the appointment from ${before.when} to ${booking.when}` +
          `${booking.whenForCustomer ? ` (${booking.whenForCustomer} for the customer)` : ""}. ` +
          "Google emailed the customer the new time.",
      };
    }),
  );

  server.tool(
    "cancel_booking",
    "Cancel the verified customer's upcoming appointment (WRITE, cannot be undone). Confirm " +
      "with the customer first. Deletes the event from the business's calendar and Google " +
      "emails the customer the cancellation. Offer get_available_slots if they want a new time.",
    {
      bookingUid: BOOKING_UID,
    },
    handle(async (args, extra) => {
      const settings = readSettings();
      const calendars = await bookableCalendars(settings);
      const { event, calendar } = await resolveBooking(extra, calendars, args.bookingUid);
      assertUpcoming(event, calendar, "cancelled");
      const booking = shapeBooking(event, calendar);
      await gcal("DELETE", `/calendars/${enc(calendar.ref)}/events/${enc(event.id)}`, {
        query: { sendUpdates: "all" },
      });
      return {
        cancelled: {
          bookingUid: booking.bookingUid,
          calendar: booking.calendar,
          when: booking.when,
        },
        summary: `Cancelled the appointment on ${booking.when}. Google emailed the cancellation to ${
          booking.attendeeEmail || "the customer"
        }.`,
      };
    }),
  );
}

module.exports = { registerBookingTools };
