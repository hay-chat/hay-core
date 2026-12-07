/**
 * Reservation tools: the guest's own booking, opened with its confirmation
 * number plus the last name or email on it (see lib/reservations.js).
 *
 *   cloudbeds_find_reservation          getReservation (or getReservations by OTA number)
 *                                       + v2 policy text
 *   cloudbeds_add_reservation_request   putReservation (arrival time) → postReservationNote
 *       https://developers.cloudbeds.com/reference/post_postreservationnote-2
 *   cloudbeds_change_reservation_dates  getReservationsWithRateDetails → putReservation rooms[]
 *   cloudbeds_cancel_reservation        putReservation status=canceled, canceledByGuest
 *       https://developers.cloudbeds.com/reference/put_putreservation-2
 *
 * Every tool re-checks the guest on each call: nothing is remembered between
 * calls, so a later call cannot act on a reservation an earlier one opened.
 */

const { z } = require("zod");
const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { handle, clean, compact, nightsBetween, stayDates } = require("../lib/format");
const { cbPost, cbPut, CloudbedsApiError } = require("../lib/client");
const { getProperty } = require("../lib/property");
const {
  resolveReservation,
  changeability,
  shapeReservation,
  reservationSummary,
  getPolicyText,
  getRoomRates,
  STATUS_LABELS,
} = require("../lib/reservations");

const guestKeys = {
  confirmation_number: z
    .string()
    .describe(
      "The reservation's confirmation number from the guest's booking email, e.g. 3UHQ0M3QXW. " +
        "A Booking.com or Expedia number works too.",
    ),
  last_name: z
    .string()
    .optional()
    .describe("Last name of the guest on the booking, as the guest gives it, e.g. Souza"),
  email: z.string().optional().describe("Email the guest booked with, if they gave that instead"),
};

const MAX_REQUEST_LENGTH = 1000;

/** "23:30", "11pm", "11:30 pm", "9h" → "HH:MM:SS"; BAD_INPUT otherwise. */
function cleanArrivalTime(value) {
  const text = clean(value);
  if (!text) return undefined;
  const match = /^(\d{1,2})(?:[:h.](\d{2}))?\s*(am|pm)?h?$/i.exec(text.replace(/\s+/g, " "));
  let hours = match ? Number(match[1]) : NaN;
  const minutes = match && match[2] ? Number(match[2]) : 0;
  const meridiem = match?.[3]?.toLowerCase();
  if (meridiem === "pm" && hours < 12) hours += 12;
  if (meridiem === "am" && hours === 12) hours = 0;
  if (!match || hours > 23 || minutes > 59 || (meridiem && Number(match[1]) > 12)) {
    throw toolError(
      "BAD_INPUT",
      `"${value}" is not a time of day. Pass the arrival time like 22:30.`,
      { details: { field: "arrival_time" } },
    );
  }
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:00`;
}

/** Reject a write when the guest's reservation cannot be changed through the agent. */
function assertChangeable(res, property, action) {
  const { canChange, reason } = changeability(res, property.timeZone);
  if (!canChange) {
    throw toolError(
      "PRECONDITION",
      `Cannot ${action} reservation ${res.reservationID}. ${reason}`,
      {
        details: { status: res.status },
      },
    );
  }
}

/** A write that may or may not have reached Cloudbeds: say so instead of guessing. */
function rethrowWrite(err, action) {
  if (err instanceof CloudbedsApiError && err.code === "PROVIDER_REFUSED") {
    throw toolError(
      "PROVIDER_REFUSED",
      `${err.message.replace(/\.?$/, ".")} Nothing was ${action}. Tell the guest and hand off to the hotel team if ` +
        "they still want the change.",
    );
  }
  throw err;
}

function registerReservationTools(server) {
  server.tool(
    "cloudbeds_find_reservation",
    "Open the guest's reservation with its confirmation number plus the last name or email on " +
      "the booking (both must match; ask for them first). Returns status, check-in and " +
      "check-out dates, room types, guests, total, amount paid, balance due, estimated arrival " +
      "time, whether it can still be changed or cancelled here, and the cancellation policy. " +
      "Never read out anything about a reservation the guest has not proved is theirs.",
    {
      ...guestKeys,
      include_policy: z
        .boolean()
        .optional()
        .describe("Also fetch the cancellation policy text (default true)"),
    },
    handle(async (args, extra) => {
      // The property first: its id routes every later call (X-PROPERTY-ID).
      const property = await getProperty();
      const res = await resolveReservation(args, extra);
      const reservation = shapeReservation(res, property);
      const policy =
        args.include_policy === false ? undefined : await getPolicyText(res.reservationID);
      return compact({
        reservation,
        cancellationPolicy: policy,
        summary: reservationSummary(reservation),
        next: reservation.canChangeOrCancel
          ? "The guest can ask to change the dates (cloudbeds_change_reservation_dates), cancel " +
            "(cloudbeds_cancel_reservation) or add a request (cloudbeds_add_reservation_request)."
          : reservation.whyNot,
      });
    }),
  );

  server.tool(
    "cloudbeds_add_reservation_request",
    "Pass a guest's request to the front desk as a note on their reservation (late arrival, " +
      "early check-in, extra bed, cot, dietary need, celebration, accessibility), and optionally " +
      "set their estimated arrival time. Needs the confirmation number plus the last name or " +
      "email on the booking. It records the request; it does not promise it. Tell the guest the " +
      "hotel will confirm.",
    {
      ...guestKeys,
      request: z
        .string()
        .describe("The guest's request in their words, e.g. 'Arriving after midnight, cot needed'"),
      arrival_time: z
        .string()
        .optional()
        .describe("Estimated arrival time if the guest gave one, e.g. 22:30 or 11pm"),
    },
    handle(async (args, extra) => {
      const request = clean(args.request);
      if (!request) {
        throw toolError("BAD_INPUT", "Pass the guest's request as text.", {
          details: { field: "request" },
        });
      }
      if (request.length > MAX_REQUEST_LENGTH) {
        throw toolError(
          "BAD_INPUT",
          `Keep the request under ${MAX_REQUEST_LENGTH} characters; summarise it.`,
          { details: { field: "request" } },
        );
      }
      const arrivalTime = cleanArrivalTime(args.arrival_time);
      await getProperty();
      const res = await resolveReservation(args, extra);
      if (["canceled", "checked_out", "no_show"].includes(res.status)) {
        throw toolError(
          "PRECONDITION",
          `Reservation ${res.reservationID} is ${STATUS_LABELS[res.status]}, so a request on it ` +
            "would not reach anyone. Hand off to the hotel team.",
        );
      }

      // The arrival time first: setting it again is harmless if the note then fails.
      if (arrivalTime) {
        await cbPut("/putReservation", {
          reservationID: res.reservationID,
          estimatedArrivalTime: arrivalTime,
        }).catch((err) => rethrowWrite(err, "changed"));
      }
      const note =
        `Guest request via chat: ${request}` +
        (arrivalTime ? `\nEstimated arrival: ${arrivalTime.slice(0, 5)}` : "");
      const response = await cbPost("/postReservationNote", {
        reservationID: res.reservationID,
        reservationNote: note,
      }).catch((err) => rethrowWrite(err, "added"));

      return compact({
        confirmationNumber: String(res.reservationID),
        noteId: clean(String(response?.reservationNoteID ?? "")),
        estimatedArrivalTime: arrivalTime?.slice(0, 5),
        summary:
          `Passed to the front desk on reservation ${res.reservationID}: "${request}"` +
          (arrivalTime ? `; estimated arrival set to ${arrivalTime.slice(0, 5)}` : "") +
          ". The hotel will confirm whether it can be arranged.",
      });
    }),
  );

  server.tool(
    "cloudbeds_change_reservation_dates",
    "Move the guest's stay to new dates, keeping the same room types, guests and rate plan. " +
      "Needs the confirmation number plus the last name or email on the booking, and the new " +
      "check_in with check_out or nights. Only for confirmed or pending direct bookings that " +
      "have not started; OTA bookings (Booking.com, Expedia…) are changed on that site. " +
      "Cloudbeds re-prices the stay and applies the hotel's change policy. Check availability " +
      "and confirm the new dates with the guest first; the change may be held for staff " +
      "approval.",
    {
      ...guestKeys,
      check_in: z.string().describe("New arrival date, YYYY-MM-DD"),
      check_out: z.string().optional().describe("New departure date, YYYY-MM-DD. Or pass nights."),
      nights: z
        .union([z.number(), z.string()])
        .optional()
        .describe("New number of nights, instead of check_out"),
    },
    handle(async (args, extra) => {
      const property = await getProperty();
      const stay = stayDates(args, property.timeZone);
      const res = await resolveReservation(args, extra);
      assertChangeable(res, property, "change the dates of");
      if (res.startDate === stay.checkIn && res.endDate === stay.checkOut) {
        throw toolError(
          "BAD_INPUT",
          `Reservation ${res.reservationID} is already ${stay.checkIn} to ${stay.checkOut}.`,
        );
      }

      const rooms = (await getRoomRates(res.reservationID)).filter(
        (r) => r.roomStatus !== "cancelled",
      );
      const subIds = rooms.map((r) => String(r.subReservationID));
      const sameStay = rooms.every(
        (r) => r.roomCheckIn === res.startDate && r.roomCheckOut === res.endDate,
      );
      if (!rooms.length || new Set(subIds).size !== subIds.length || !sameStay) {
        throw toolError(
          "PRECONDITION",
          `Reservation ${res.reservationID} has rooms on different dates (a split stay), so the ` +
            "hotel team has to move it. Hand off to the team with the new dates.",
        );
      }

      const before = shapeReservation(res, property);
      let response;
      try {
        response = await cbPut("/putReservation", {
          reservationID: res.reservationID,
          modifiedByGuest: true,
          rooms: rooms.map((r) =>
            compact({
              subReservationID: String(r.subReservationID),
              roomTypeID: String(r.roomTypeID),
              checkinDate: stay.checkIn,
              checkoutDate: stay.checkOut,
              adults: Number(r.adults) || 1,
              children: Number(r.children) || 0,
              rateID: clean(String(r.rateID ?? "")),
            }),
          ),
        });
      } catch (err) {
        rethrowWrite(err, "changed");
      }

      const after = response?.data?.reservationID
        ? shapeReservation(response.data, property)
        : shapeReservation(
            await resolveReservation({ ...args, confirmation_number: res.reservationID }, extra),
            property,
          );
      return compact({
        reservation: after,
        previous: { checkIn: before.checkIn, checkOut: before.checkOut, total: before.total },
        summary:
          `Reservation ${res.reservationID} now runs ${after.checkIn} to ${after.checkOut} ` +
          `(${nightsBetween(after.checkIn, after.checkOut)} nights)` +
          (after.total ? `; new total ${after.total}` : "") +
          (before.total && after.total && before.total !== after.total
            ? ` (was ${before.total})`
            : "") +
          (after.balanceDue ? `, balance due ${after.balanceDue}` : "") +
          ".",
      });
    }),
  );

  server.tool(
    "cloudbeds_cancel_reservation",
    "Cancel the guest's reservation in Cloudbeds, recorded as cancelled by the guest; Cloudbeds " +
      "emails the guest and the hotel. Needs the confirmation number plus the last name or " +
      "email on the booking. Only for confirmed or pending direct bookings that have not " +
      "started; OTA bookings are cancelled on that site. This cannot be undone: first read the " +
      "cancellation policy with cloudbeds_find_reservation, tell the guest any fee, and get " +
      "their clear yes. It is held for staff approval. Refunds are made by the hotel, not here.",
    {
      ...guestKeys,
      reason: z
        .string()
        .optional()
        .describe("Why the guest is cancelling, in a few words; saved as a note for the hotel"),
    },
    handle(async (args, extra) => {
      const property = await getProperty();
      const res = await resolveReservation(args, extra);
      assertChangeable(res, property, "cancel");
      const policy = await getPolicyText(res.reservationID);

      try {
        await cbPut("/putReservation", {
          reservationID: res.reservationID,
          status: "canceled",
          canceledByGuest: true,
          sendStatusChangeEmail: true,
        });
      } catch (err) {
        rethrowWrite(err, "cancelled");
      }

      const reason = clean(args.reason);
      let noteSaved = false;
      if (reason) {
        // The cancellation stands either way; a missing note is only reported.
        noteSaved = await cbPost("/postReservationNote", {
          reservationID: res.reservationID,
          reservationNote: `Cancelled by the guest via chat. Reason: ${reason.slice(0, MAX_REQUEST_LENGTH)}`,
        })
          .then(() => true)
          .catch((err) => {
            console.error(`[cloudbeds] cancellation note not saved: ${err?.code || err}`);
            return false;
          });
      }

      return compact({
        confirmationNumber: String(res.reservationID),
        status: "cancelled",
        cancellationPolicy: policy,
        reasonNoteSaved: reason ? noteSaved : undefined,
        summary:
          `Reservation ${res.reservationID} (${res.startDate} to ${res.endDate}) is cancelled. ` +
          "Cloudbeds emails the guest a confirmation.",
        next:
          "Any fee or refund follows the cancellation policy and is handled by the hotel; do " +
          "not promise a refund amount.",
      });
    }),
  );
}

module.exports = { registerReservationTools, cleanArrivalTime };
