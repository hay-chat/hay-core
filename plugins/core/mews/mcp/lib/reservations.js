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
 * or phone. Errors never echo anything from the reservation.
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
 * (a Booking.com or other OTA reference). NOT_FOUND with guidance otherwise.
 */
async function findReservations(ref) {
  const number = reservationNumberFrom(ref);
  const byNumber = await mews(RESERVATIONS_OP, { Numbers: [number], Limitation: { Count: 10 } });
  let reservations = byNumber?.Reservations || [];
  if (!reservations.length) {
    const byChannel = await mews(RESERVATIONS_OP, { ChannelNumbers: [number], Limitation: { Count: 10 } });
    reservations = byChannel?.Reservations || [];
  }
  if (!reservations.length) {
    throw toolError(
      "NOT_FOUND",
      `No reservation with number ${number}. Ask the guest to check the number in their confirmation ` +
        "email; if they booked through a travel site, that site's booking reference works too.",
    );
  }
  return reservations;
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

/**
 * Gate for a tool that reads or acts on one reservation. Throws a PII-free PRECONDITION
 * unless the caller may see it.
 */
function assertReservationAccess(reservation, customer, args, extra) {
  const identity = callerIdentity(extra);
  if (identity.trust === "staff") return;
  if (reservation.AccountType !== "Customer" || !customer) {
    throw toolError(
      "PRECONDITION",
      "This reservation belongs to a company account, so its details can only be shared by the " +
        "hotel team. Offer to hand off.",
      { details: { reason: "COMPANY_RESERVATION" } },
    );
  }
  if (ownsRecord(identity, contactsOf(customer))) return;
  const lastName = fold(args.last_name);
  if (lastName && lastNamesOf(customer).includes(lastName)) return;
  if (!lastName && !hasIdentity(args)) {
    throw toolError(
      "PRECONDITION",
      "Ask the guest for the last name (or the email) the reservation is under first; the " +
        "reservation can only be opened after it matches.",
      { details: { reason: "IDENTITY_REQUIRED" } },
    );
  }
  if (hasIdentity(args) && matchIdentity(contactsOf(customer), args)) return;
  throw toolError(
    "PRECONDITION",
    "The details given do not match this reservation. Nothing about it can be shared or changed; " +
      "do not reveal or hint at any name, email or date on it. Ask the guest to check the " +
      "confirmation number and the name it was booked under, or hand off to the hotel team.",
    { details: { reason: "IDENTITY_MISMATCH" } },
  );
}

/**
 * Resolve the reservation(s) for a confirmation number and keep those the caller may see.
 * Several reservations can share one OTA reference (a multi-room booking).
 */
async function resolveReservationsFor(args, extra) {
  const reservations = await findReservations(args.reservation_number);
  const customers = await getCustomers(reservations.map((r) => (r.AccountType === "Customer" ? r.AccountId : null)));
  const allowed = [];
  let lastError = null;
  for (const r of reservations) {
    try {
      assertReservationAccess(r, customers.get(r.AccountId), args, extra);
      allowed.push({ reservation: r, customer: customers.get(r.AccountId) || null });
    } catch (err) {
      lastError = err;
    }
  }
  if (!allowed.length) throw lastError;
  return allowed;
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
  assertReservationAccess,
  resolveReservationsFor,
  getBalance,
  summarizeReservation,
};
