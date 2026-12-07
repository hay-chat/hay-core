/**
 * Reservation lookup, the guest identity gate, and the guest-facing summary.
 *
 *   reservations/getAll/2023-06-06   by confirmation Numbers, ChannelNumbers or AccountIds
 *     https://docs.mews.com/connector-api/operations/reservations#get-all-reservations-ver-2023-06-06
 *   customers/getAll                 the reservation owner's name, email and phone
 *   orderitems/getAll                charges on the reservation (ServiceOrderIds)
 *   payments/getAll                  payments recorded against the reservation (ReservationIds)
 *
 * A reservation is opened only for staff, the verified customer core sent (matching the owner's
 * email/phone), or a guest who gives the confirmation number AND the owner's last name, email
 * or phone. An unknown number, details that do not match and a company reservation all get the
 * same NOT_FOUND, so the gate is not an oracle for which numbers exist. Errors never echo
 * anything from the reservation.
 */

const { mews, mewsAll } = require("./client");
const { toolError, fold, money, localDateTime, nightsBetween, localDate } = require("./format");
const { callerIdentity, ownsRecord, matchIdentity, hasIdentity } = require("@hay/plugin-sdk/identity");

const RESERVATIONS_OP = "reservations/getAll/2023-06-06";

const STATE_MEANING = Object.freeze({
  Inquired: "An enquiry: not confirmed by the guest or the hotel yet.",
  Enquired: "An enquiry: not confirmed by the guest or the hotel yet.",
  Requested: "On the waitlist: the guest asked, the hotel has not confirmed yet.",
  Optional: "Held by the hotel for the guest, waiting for the guest to confirm.",
  Confirmed: "Confirmed; the guest has not checked in yet.",
  Started: "Checked in; the guest is staying now.",
  Processed: "Checked out; the stay is over.",
  Canceled: "Cancelled.",
});

/** Parse the confirmation number the guest typed ("#1234", " 1234 ", "TW48ZP"). */
function reservationNumberFrom(ref) {
  const value = String(ref ?? "")
    .trim()
    .replace(/^(reservation|booking|reserva|confirmation)\s*/i, "")
    .replace(/^(n[ºo°.]+|#|no\.?)\s*/i, "")
    .trim();
  if (/^[A-Za-z0-9][A-Za-z0-9-]{0,39}$/.test(value)) return value;
  throw toolError(
    "BAD_INPUT",
    `"${ref}" is not a reservation confirmation number. Ask the guest for the number in their ` +
      "confirmation email (or the booking reference from the site they booked on).",
  );
}

/**
 * Reservations with this confirmation number; when none, those with this channel number
 * (a Booking.com or other OTA reference). An empty list when neither matches.
 */
async function findReservations(number) {
  const byNumber = await mews(RESERVATIONS_OP, { Numbers: [number], Limitation: { Count: 10 } });
  const reservations = byNumber?.Reservations || [];
  if (reservations.length) return reservations;
  const byChannel = await mews(RESERVATIONS_OP, { ChannelNumbers: [number], Limitation: { Count: 10 } });
  return byChannel?.Reservations || [];
}

async function getCustomers(ids) {
  const unique = [...new Set(ids.filter(Boolean))];
  if (!unique.length) return new Map();
  const customers = await mewsAll(
    "customers/getAll",
    { CustomerIds: unique, Extent: { Customers: true, Addresses: false } },
    "Customers",
    { max: unique.length },
  );
  return new Map(customers.map((c) => [c.Id, c]));
}

/** The owner's emails/phones, as the SDK identity helpers want them. */
function contactsOf(customer) {
  return { emails: [customer?.Email], phones: [customer?.Phone] };
}

function lastNamesOf(customer) {
  const names = [customer?.LastName, customer?.SecondLastName, [customer?.LastName, customer?.SecondLastName].filter(Boolean).join(" ")];
  return names.map(fold).filter(Boolean);
}

const IDENTITY_REQUIRED = () =>
  toolError(
    "PRECONDITION",
    "Ask the guest for the last name (or the email) the reservation is under first; the " +
      "reservation can only be opened after it matches.",
    { details: { reason: "IDENTITY_REQUIRED" } },
  );

/**
 * One answer for an unknown number, details that do not match, and a company reservation,
 * so the tool cannot be used to learn whether a number exists or whose it is.
 */
const noMatch = (number) =>
  toolError(
    "NOT_FOUND",
    `No reservation matches number ${number} with the details given. Nothing about any ` +
      "reservation can be shared or changed; do not guess or hint at any name, email or date. " +
      "Ask the guest to check the number in their confirmation email (a travel site's booking " +
      "reference works too) and the last name or email it is under. If it still does not match " +
      "(for example a stay booked by a company), hand off to the hotel team.",
    { details: { reason: "NO_MATCH" } },
  );

/** May this non-staff caller open this reservation? Company reservations are staff-only. */
function guestMayOpen(identity, reservation, customer, args) {
  if (reservation.AccountType !== "Customer" || !customer) return false;
  if (ownsRecord(identity, contactsOf(customer))) return true;
  const lastName = fold(args.last_name);
  if (lastName && lastNamesOf(customer).includes(lastName)) return true;
  return hasIdentity(args) && matchIdentity(contactsOf(customer), args) !== null;
}

/**
 * Resolve the reservation(s) for a confirmation number and keep those the caller may see:
 * staff see any; others only those whose owner is the verified customer or matches the last
 * name, email or phone given. Several reservations can share one OTA reference (a multi-room
 * booking). Errors never echo anything from a reservation.
 */
async function resolveReservationsFor(args, extra) {
  const identity = callerIdentity(extra);
  const number = reservationNumberFrom(args.reservation_number);
  const hasProof = Boolean(fold(args.last_name)) || hasIdentity(args);
  // Nobody to recognise and nothing to match: ask before looking anything up.
  if (identity.trust === "none" && !hasProof) throw IDENTITY_REQUIRED();

  const reservations = await findReservations(number);
  const customers = await getCustomers(reservations.map((r) => (r.AccountType === "Customer" ? r.AccountId : null)));
  const withCustomer = reservations.map((r) => ({ reservation: r, customer: customers.get(r.AccountId) || null }));

  if (identity.trust === "staff") {
    if (withCustomer.length) return withCustomer;
    throw toolError(
      "NOT_FOUND",
      `No reservation with number ${number}. Check the number in the confirmation email; if the ` +
        "guest booked through a travel site, that site's booking reference works too.",
    );
  }

  const allowed = withCustomer.filter(({ reservation, customer }) => guestMayOpen(identity, reservation, customer, args));
  if (allowed.length) return allowed;
  // A verified guest gave a number that is not theirs (or none exists): same answer either way.
  if (!hasProof) throw IDENTITY_REQUIRED();
  throw noMatch(number);
}

/** Charges, payments and what is left to pay on one reservation, in the property's currency. */
async function getBalance(reservationId, currency) {
  const [items, payments] = await Promise.all([
    mewsAll(
      "orderItems/getAll",
      { ServiceOrderIds: [reservationId], ...(currency ? { Currency: currency } : {}) },
      "OrderItems",
      { max: 1000 },
    ),
    mewsAll(
      "payments/getAll",
      { ReservationIds: [reservationId], States: ["Charged"], ...(currency ? { Currency: currency } : {}) },
      "Payments",
      { max: 1000 },
    ),
  ]);
  const counted = (x) => x.AccountingState === "Open" || x.AccountingState === "Closed";
  const charges = items.filter(counted).reduce((sum, i) => sum + Number(i.Amount?.GrossValue || 0), 0);
  // Mews stores payments as negative amounts; refunds are positive.
  const paid = -payments.filter(counted).reduce((sum, p) => sum + Number(p.Amount?.GrossValue || 0), 0);
  const cur = currency || items[0]?.Amount?.Currency || payments[0]?.Amount?.Currency || null;
  return {
    currency: cur,
    charges: money(charges),
    paid: money(paid),
    balanceDue: money(Math.max(0, charges - paid)),
    note:
      "Charges and payments recorded on this reservation in Mews. Payments made on a separate " +
      "bill may not show here; the hotel confirms the final amount at check-out.",
  };
}

function guestCount(reservation) {
  return (reservation.PersonCounts || []).reduce((sum, p) => sum + Number(p.Count || 0), 0);
}

/** The reservation as the agent needs it to answer the guest. */
function summarizeReservation(reservation, { customer, timeZone, roomTypes, rates, times, balance }) {
  const start = reservation.ScheduledStartUtc || reservation.StartUtc;
  const end = reservation.ScheduledEndUtc || reservation.EndUtc;
  const arrival = start ? localDate(Date.parse(start), timeZone) : null;
  const departure = end ? localDate(Date.parse(end), timeZone) : null;
  const options = reservation.Options || {};
  return {
    number: reservation.Number,
    channelNumber: reservation.ChannelNumber || null,
    state: reservation.State,
    stateMeaning: STATE_MEANING[reservation.State] ?? null,
    guestName: customer ? [customer.FirstName, customer.LastName].filter(Boolean).join(" ") : null,
    arrival,
    departure,
    nights: arrival && departure ? nightsBetween(arrival, departure) : null,
    checkIn: localDateTime(start, timeZone),
    checkOut: localDateTime(end, timeZone),
    checkInFrom: times?.checkInFrom ?? null,
    checkOutBy: times?.checkOutBy ?? null,
    timeZone,
    checkedInAt: localDateTime(reservation.ActualStartUtc, timeZone),
    checkedOutAt: localDateTime(reservation.ActualEndUtc, timeZone),
    ownerCheckedIn: Boolean(options.OwnerCheckedIn),
    guests: guestCount(reservation),
    roomType: roomTypes?.get(reservation.RequestedResourceCategoryId)?.name ?? null,
    rate: rates?.get(reservation.RateId)?.name ?? null,
    purpose: reservation.Purpose ?? null,
    bookedVia: reservation.Origin ?? null,
    cancelledAt: localDateTime(reservation.CancelledUtc, timeZone),
    cancellationReason: reservation.CancellationReason ?? null,
    balance: balance ?? null,
  };
}

module.exports = {
  RESERVATIONS_OP,
  STATE_MEANING,
  reservationNumberFrom,
  findReservations,
  getCustomers,
  contactsOf,
  resolveReservationsFor,
  getBalance,
  summarizeReservation,
};
