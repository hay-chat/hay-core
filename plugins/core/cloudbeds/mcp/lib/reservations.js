/**
 * Reservations: find one by the number the guest has, check it is theirs, and
 * shape it for a conversation.
 *
 *   GET /getReservation?reservationID=…        the Cloudbeds confirmation number
 *       https://developers.cloudbeds.com/reference/get_getreservation-2
 *   GET /getReservations?sourceReservationId=… an OTA's number (Booking.com, Expedia…)
 *       https://developers.cloudbeds.com/reference/get_getreservations-2
 *   GET /getReservationsWithRateDetails        rate id of each room (date changes)
 *       https://developers.cloudbeds.com/reference/get_getreservationswithratedetails-2
 *   GET (v2) /smart-policies/v1/reservations/{id}/policy-information
 *       the cancellation policy text, best effort
 *       https://developers.cloudbeds.com/reference/getbookingpolicyinformationcontrollergetbookingpolicyinformation
 *
 * Who may open a reservation: staff; the verified customer core sent whose
 * email or phone is on it; or anyone who gives its confirmation number AND the
 * last name or email of a guest on it. Everything else reads as "no match",
 * the same answer as a wrong number, so the tool cannot be used to find out
 * whose booking a number is. Card details, documents, addresses, phones and
 * the other guests' contact details are never returned.
 */

const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { callerIdentity, ownsRecord, sameEmail } = require("@hay/plugin-sdk/identity");
const { cbGet, CloudbedsApiError } = require("./client");
const {
  clean,
  cleanEmail,
  compact,
  money,
  nightsBetween,
  norm,
  num,
  todayIn,
} = require("./format");

const STATUS_LABELS = {
  confirmed: "confirmed",
  not_confirmed: "pending confirmation",
  canceled: "cancelled",
  checked_in: "checked in (the guest is in house)",
  checked_out: "checked out",
  no_show: "no-show",
};

/** Statuses a guest may still change or cancel through the agent. */
const OPEN_STATUSES = new Set(["confirmed", "not_confirmed"]);

/**
 * "#3uh-q0m 3qxw" → "3UHQ0M3QXW". Cloudbeds and OTA references are upper-case
 * letters and digits; people type them in any case, with spaces or dashes.
 */
function cleanConfirmation(value) {
  const text = clean(value);
  if (!text) {
    throw toolError(
      "BAD_INPUT",
      "Ask the guest for their confirmation number first (it is in their booking email).",
      { details: { field: "confirmation_number" } },
    );
  }
  return text.replace(/^#/, "").replace(/[\s-]+/g, "").toUpperCase();
}

const sameRef = (a, b) =>
  Boolean(a) &&
  Boolean(b) &&
  String(a)
    .replace(/[\s-]+/g, "")
    .toLowerCase() ===
    String(b)
      .replace(/[\s-]+/g, "")
      .toLowerCase();

const guestsOf = (res) =>
  res && res.guestList && typeof res.guestList === "object" ? Object.values(res.guestList) : [];

/** Emails and phones on the reservation, for @hay/plugin-sdk/identity checks. */
function contactsOf(res) {
  const guests = guestsOf(res);
  return {
    emails: [res.guestEmail, ...guests.map((g) => g.guestEmail)].filter(Boolean),
    phones: guests.flatMap((g) => [g.guestPhone, g.guestCellPhone]).filter(Boolean),
  };
}

/** Normalised last names on the reservation (each guest's, and the main guest name's last word). */
function lastNamesOf(res) {
  const names = guestsOf(res).map((g) => norm(g.guestLastName));
  const mainWords = norm(res.guestName).split(" ").filter(Boolean);
  if (mainWords.length > 1) names.push(mainWords[mainWords.length - 1]);
  return names.filter((n) => n.length >= 2);
}

/**
 * Whether what the guest typed names a guest on the reservation: their last
 * name (alone, or ending a full name) or their email.
 */
function guestMatches(res, { lastName, email }) {
  if (res.isAnonymized) return false;
  if (email && contactsOf(res).emails.some((e) => sameEmail(e, email))) return true;
  const given = norm(lastName);
  if (!given) return false;
  return lastNamesOf(res).some((name) => given === name || given.endsWith(` ${name}`));
}

const noMatch = (confirmation) =>
  toolError(
    "NOT_FOUND",
    `No reservation matches confirmation number ${confirmation} with that last name or email. ` +
      "Ask the guest to check both against their booking confirmation email (the last name of " +
      "the guest who booked). Do not guess or hint at other names. If it still does not match, " +
      "hand off to the hotel team.",
    { details: { reason: "NO_MATCH" } },
  );

const NEEDS_NAME =
  "Ask the guest for the last name on the booking (or the email used to book) as well as the " +
  "confirmation number; the reservation can only be opened when both match.";

async function getById(reservationID) {
  try {
    const response = await cbGet("/getReservation", { reservationID });
    return response?.data || null;
  } catch (err) {
    if (err instanceof CloudbedsApiError && err.notFound) return null;
    throw err;
  }
}

/** Reservations whose OTA number (thirdPartyIdentifier) is exactly `ref`. */
async function getByOtaRef(ref) {
  const response = await cbGet("/getReservations", { sourceReservationId: ref, pageSize: 5 });
  const hits = (Array.isArray(response?.data) ? response.data : []).filter((r) =>
    sameRef(r.thirdPartyIdentifier, ref),
  );
  const full = await Promise.all(hits.map((r) => getById(r.reservationID)));
  return full.filter(Boolean);
}

/**
 * The reservation the guest means, once it is shown to be theirs.
 * @param {{ confirmation_number?: string, last_name?: string, email?: string }} args
 * @param {object} extra MCP handler extra (core's verified customer in `_meta`)
 */
async function resolveReservation(args, extra) {
  const identity = callerIdentity(extra);
  const confirmation = cleanConfirmation(args.confirmation_number);
  const given = { lastName: clean(args.last_name), email: cleanEmail(args.email) };
  const hasProof = Boolean(given.lastName || given.email);
  // Nobody to recognise and nothing to match: ask before looking anything up.
  if (!hasProof && identity.trust !== "staff" && identity.trust !== "verified") {
    throw toolError("PRECONDITION", NEEDS_NAME, { details: { reason: "IDENTITY_REQUIRED" } });
  }

  const byId = await getById(confirmation);
  const candidates = byId ? [byId] : await getByOtaRef(confirmation);

  if (identity.trust === "staff") {
    if (candidates.length === 1) return candidates[0];
    if (candidates.length > 1 && hasProof) {
      const matching = candidates.filter((r) => guestMatches(r, given));
      if (matching.length === 1) return matching[0];
    }
    if (candidates.length > 1) {
      throw toolError(
        "PRECONDITION",
        `Several reservations carry the reference ${confirmation}; pass the guest's last name too.`,
      );
    }
    throw toolError("NOT_FOUND", `No reservation has the confirmation number ${confirmation}.`);
  }

  const owned = candidates.filter((r) => ownsRecord(identity, contactsOf(r)));
  if (owned.length === 1) return owned[0];
  if (!hasProof) {
    // A verified customer gave a number that is not on their own record.
    throw toolError("PRECONDITION", NEEDS_NAME, { details: { reason: "IDENTITY_REQUIRED" } });
  }
  const matching = candidates.filter((r) => guestMatches(r, given));
  if (matching.length === 1) return matching[0];
  throw noMatch(confirmation);
}

// ─────────────────────────────── shaping ───────────────────────────────

/** Rooms of a reservation, assigned or not, without guest contact details. */
function roomsOf(res) {
  const assigned = (res.assigned || []).map((r) => ({ ...r, isAssigned: true }));
  const unassigned = (res.unassigned || []).map((r) => ({ ...r, isAssigned: false }));
  return [...assigned, ...unassigned].map((r) =>
    compact({
      roomType: clean(r.roomTypeName),
      roomNumber: r.isAssigned ? clean(r.roomName) : undefined,
      checkIn: clean(r.startDate),
      checkOut: clean(r.endDate),
      adults: num(r.adults),
      children: num(r.children),
    }),
  );
}

/** Whether the agent may change or cancel this reservation, and why not. */
function changeability(res, timeZone) {
  if (!OPEN_STATUSES.has(res.status)) {
    return {
      canChange: false,
      reason:
        `The reservation is ${STATUS_LABELS[res.status] || res.status}; only confirmed or ` +
        "pending reservations can be changed or cancelled here.",
    };
  }
  if (clean(res.thirdPartyIdentifier)) {
    return {
      canChange: false,
      reason:
        `It was booked through ${clean(res.source) || "an online travel agency"}, so dates and ` +
        "cancellations are changed there (the guest uses their booking on that site), or by the " +
        "hotel team.",
    };
  }
  const checkIn = clean(res.startDate);
  if (checkIn && checkIn < todayIn(timeZone)) {
    return {
      canChange: false,
      reason: "The stay has already started; changes are handled by the front desk.",
    };
  }
  return { canChange: true };
}

/** The reservation as the agent may relay it to the guest who proved it is theirs. */
function shapeReservation(res, property) {
  const currency = property.currency;
  const balanceDetailed =
    res.balanceDetailed && typeof res.balanceDetailed === "object" ? res.balanceDetailed : {};
  const checkIn = clean(res.startDate);
  const checkOut = clean(res.endDate);
  const rooms = roomsOf(res);
  const { canChange, reason } = changeability(res, property.timeZone);
  return compact({
    confirmationNumber: String(res.reservationID),
    otaReference: clean(res.thirdPartyIdentifier),
    bookedVia: clean(res.source),
    status: STATUS_LABELS[res.status] || res.status,
    guestName: clean(res.guestName),
    checkIn,
    checkOut,
    nights: checkIn && checkOut ? nightsBetween(checkIn, checkOut) : undefined,
    adults: rooms.reduce((sum, r) => sum + (r.adults || 0), 0) || undefined,
    children: rooms.reduce((sum, r) => sum + (r.children || 0), 0) || undefined,
    rooms,
    estimatedArrivalTime: clean(res.estimatedArrivalTime),
    mealPlans: clean(res.mealPlans),
    total: money(res.total ?? balanceDetailed.grandTotal, currency),
    paid: money(balanceDetailed.paid, currency),
    balanceDue: money(res.balance, currency),
    canChangeOrCancel: canChange,
    whyNot: reason,
  });
}

/** One sentence the agent can relay. */
function reservationSummary(shaped) {
  const roomTypes = [...new Set((shaped.rooms || []).map((r) => r.roomType).filter(Boolean))];
  const parts = [
    `Reservation ${shaped.confirmationNumber} is ${shaped.status}`,
    `${shaped.checkIn} to ${shaped.checkOut}` +
      (shaped.nights ? ` (${shaped.nights} night${shaped.nights > 1 ? "s" : ""})` : ""),
  ];
  if (roomTypes.length) parts.push(roomTypes.join(", "));
  if (shaped.total) parts.push(`total ${shaped.total}`);
  if (shaped.balanceDue) parts.push(`balance due ${shaped.balanceDue}`);
  return `${parts.join(", ")}.`;
}

/** The reservation's cancellation policy as text, or undefined when Cloudbeds has none to give. */
async function getPolicyText(reservationID) {
  try {
    const response = await cbGet(
      `/smart-policies/v1/reservations/${encodeURIComponent(reservationID)}/policy-information`,
      {},
      { v2: true, timeoutMs: 8000 },
    );
    return clean(typeof response?.policyText === "string" ? response.policyText : undefined);
  } catch (err) {
    console.error(`[cloudbeds] policy text unavailable: ${err?.code || err?.message || err}`);
    return undefined;
  }
}

/** Each room's rate id, keyed by subReservationID (needed to keep the rate on a date change). */
async function getRoomRates(reservationID) {
  const response = await cbGet("/getReservationsWithRateDetails", { reservationID });
  const res = (Array.isArray(response?.data) ? response.data : []).find(
    (r) => String(r.reservationID) === String(reservationID),
  );
  return Array.isArray(res?.rooms) ? res.rooms : [];
}

module.exports = {
  STATUS_LABELS,
  OPEN_STATUSES,
  cleanConfirmation,
  contactsOf,
  guestMatches,
  resolveReservation,
  changeability,
  shapeReservation,
  reservationSummary,
  getPolicyText,
  getRoomRates,
};
