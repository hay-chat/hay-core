/**
 * Reservations: find one by its confirmation code, decide whether the person
 * asking may see it, and shape it for a reply.
 *
 * The gate: a reservation is opened only for the Hay.chat team (playground),
 * for the guest core verified in this conversation when their email/phone is
 * on the booking, or when the person gives the confirmation code AND an email,
 * phone or last name that matches the guest on it. A wrong code and wrong
 * details get the same answer, so the tool cannot be used to probe codes.
 *
 * @see https://open-api-docs.guesty.com/reference/reservationsopenapicontroller_searchreservations.md
 *      GET /reservations-v3/search?filter[confirmationCode]=…
 * @see https://open-api-docs.guesty.com/reference/reservationsopenapicontroller_getreservationsbyids.md
 *      GET /reservations-v3?reservationIds=… (conversationId)
 * @see https://open-api-docs.guesty.com/reference/guestsopenapicontroller_getguest.md
 *      GET /guests-crud/{guestId}?fields=…
 * @see https://open-api-docs.guesty.com/reference/reservationscontroller_foliobalances.md
 *      GET /accounting-api/reservations/{id}/balance (Guesty Accounting add-on)
 * @see https://open-api-docs.guesty.com/reference/guestfoliocontroller_getfoliooverview.md
 *      GET /guest-folio/overview?reservationIds=…&fields=…
 */

const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { ownsRecord, matchIdentity } = require("@hay/plugin-sdk/identity");
const { guestyApi } = require("./client");
const { normalize, STATUS_LABELS, channelLabel, daysBetween, round2 } = require("./format");

const GUEST_FIELDS = "firstName lastName fullName email emails phone phones";

/** Statuses whose guest may get the address, entry instructions and door code. */
const ARRIVAL_STATUSES = new Set(["confirmed", "checked_in"]);

const NO_MATCH =
  "No reservation matches that confirmation code with the details given. Do not guess or " +
  "reveal anything about any booking. Ask the guest to copy the confirmation code from their " +
  "booking confirmation (Airbnb, Booking.com or the host's email) and to give the email, " +
  "phone or last name the booking is under; if it still does not match, hand off to the team.";

function cleanCode(code) {
  return String(code || "")
    .trim()
    .replace(/^#/, "")
    .replace(/\s+/g, "");
}

/** The search hit for a confirmation code, or null. Codes are tried as typed and upper-cased. */
async function searchByCode(code) {
  const q = cleanCode(code);
  if (!q || q.length < 4 || /,/.test(q)) return null;
  const variants = [...new Set([q, q.toUpperCase()])];
  const res = await guestyApi("GET", "/reservations-v3/search", {
    query: { "filter[confirmationCode]": variants.join(","), limit: 5 },
  });
  const hits = (res?.results || []).filter(
    (r) => String(r.confirmationCode || "").toLowerCase() === q.toLowerCase(),
  );
  return hits.find((r) => r.confirmationCode === q) || hits[0] || null;
}

async function getGuest(guestId) {
  if (!guestId) return null;
  try {
    return await guestyApi("GET", `/guests-crud/${encodeURIComponent(guestId)}`, {
      query: { fields: GUEST_FIELDS },
    });
  } catch (err) {
    if (err?.status === 404) return null;
    throw err;
  }
}

function guestContacts(guest) {
  const emails = [guest?.email, ...(Array.isArray(guest?.emails) ? guest.emails : [])].filter(Boolean);
  const phones = [guest?.phone, ...(Array.isArray(guest?.phones) ? guest.phones : [])].filter(Boolean);
  return { emails, phones };
}

/**
 * True when `given` is the guest's whole last name or its final word (accents,
 * case and spacing ignored), at least two characters long. Other parts of the
 * name, such as the "da" in "da Silva", do not count.
 */
function lastNameMatches(guest, given) {
  const want = normalize(given);
  if (want.length < 2) return false;
  const last = normalize(guest?.lastName);
  if (last && (last === want || last.split(" ").at(-1) === want)) return true;
  const full = normalize(guest?.fullName).split(" ").filter(Boolean);
  return full.length > 1 && full[full.length - 1] === want;
}

const hasDetails = ({ email, phone, lastName } = {}) =>
  Boolean(String(email || "").trim() || String(phone || "").trim() || String(lastName || "").trim());

/** Throws unless this caller may see or act on a reservation of this guest. */
function assertGuestAccess(identity, guest, given) {
  if (identity.trust === "staff") return;
  const onRecord = guestContacts(guest);
  if (guest && ownsRecord(identity, onRecord)) return;
  if (guest && matchIdentity(onRecord, given)) return;
  if (guest && lastNameMatches(guest, given.lastName)) return;
  throw toolError("NOT_FOUND", NO_MATCH, { details: { reason: "NO_MATCH" } });
}

/**
 * The gated lookup every reservation tool starts with. Returns the search
 * hit and the guest; throws the same NOT_FOUND for an unknown code and for
 * details that do not match.
 */
async function loadGatedReservation(identity, { confirmationCode, email, phone, lastName }) {
  if (!cleanCode(confirmationCode)) {
    throw toolError(
      "BAD_INPUT",
      "Ask the guest for their confirmation code (on their booking confirmation) first.",
      { details: { field: "confirmationCode" } },
    );
  }
  if (identity.trust === "none" && !hasDetails({ email, phone, lastName })) {
    throw toolError(
      "PRECONDITION",
      "Ask the guest for the email, phone or last name the booking is under; the reservation " +
        "is only opened when it matches.",
      { details: { reason: "IDENTITY_REQUIRED" } },
    );
  }
  const reservation = await searchByCode(confirmationCode);
  if (!reservation) {
    if (identity.trust === "staff") {
      throw toolError("NOT_FOUND", `No Guesty reservation with the confirmation code "${cleanCode(confirmationCode)}".`, {
        details: { field: "confirmationCode" },
      });
    }
    throw toolError("NOT_FOUND", NO_MATCH, { details: { reason: "NO_MATCH" } });
  }
  const guest = await getGuest(reservation.guestId);
  assertGuestAccess(identity, guest, { email, phone, lastName });
  return { reservation, guest };
}

/** conversationId of a reservation (only GET by ids carries it). */
async function getConversationId(reservationId) {
  const res = await guestyApi("GET", "/reservations-v3", { query: { reservationIds: reservationId } });
  const full = Array.isArray(res) ? res.find((r) => r._id === reservationId) || res[0] : null;
  return full?.conversationId || null;
}

/**
 * What the guest paid / owes, from whatever this account exposes. Both
 * sources are optional in Guesty (accounting is a paid add-on), so a refusal
 * leaves the field null instead of failing the lookup.
 */
async function loadPayment(reservation) {
  const id = reservation.reservationId;
  const [balance, folio] = await Promise.allSettled([
    guestyApi("GET", `/accounting-api/reservations/${encodeURIComponent(id)}/balance`),
    guestyApi("GET", "/guest-folio/overview", {
      query: { reservationIds: id, fields: "currency,subTotalPrice,totalTaxes" },
    }),
  ]);
  for (const r of [balance, folio]) {
    if (r.status === "rejected" && ![400, 403, 404].includes(r.reason?.status)) throw r.reason;
  }
  const overview = folio.status === "fulfilled" ? folio.value?.results?.[0] : null;
  const total =
    overview && Number.isFinite(Number(overview.subTotalPrice))
      ? round2(Number(overview.subTotalPrice) + Number(overview.totalTaxes || 0))
      : null;
  const folioBalance =
    balance.status === "fulfilled" && Number.isFinite(Number(balance.value?.balance))
      ? round2(balance.value.balance)
      : null;
  const paidToChannel = reservation.channelMetadata?.merchantOfRecord === "CHANNEL";
  return {
    total,
    balance: folioBalance,
    currency:
      (balance.status === "fulfilled" && balance.value?.currency) || overview?.currency || null,
    paidThrough: paidToChannel ? channelLabel(reservation.channel, reservation.source) : null,
  };
}

function guestCounts(reservation) {
  const stays = Array.isArray(reservation.stay) ? reservation.stay : [];
  const first = stays[0] || {};
  const n = first.numberOfGuests || {};
  return {
    total: first.guestsCount ?? null,
    adults: n.numberOfAdults ?? null,
    children: n.numberOfChildren ?? null,
    infants: n.numberOfInfants ?? null,
    pets: n.numberOfPets ?? null,
  };
}

/**
 * The reply-ready reservation. Leaves out the notes (they hold the key code),
 * the channel's guest contact data (it holds a suggested door code) and any
 * contact detail of the guest beyond their first name.
 */
function shapeReservation(reservation, guest, listing) {
  const checkIn = reservation.checkInDateLocalized || null;
  const checkOut = reservation.checkOutDateLocalized || null;
  const listingId = reservation.stay?.[0]?.listingId || null;
  return {
    reservationId: reservation.reservationId,
    confirmationCode: reservation.confirmationCode,
    status: reservation.status,
    statusLabel: STATUS_LABELS[reservation.status] || reservation.status,
    channel: channelLabel(reservation.channel, reservation.source),
    listing: { listingId, title: listing?.title || listing?.nickname || null },
    checkIn,
    checkOut,
    nights: checkIn && checkOut ? daysBetween(checkIn, checkOut) : null,
    checkInTime: listing?.defaultCheckInTime || null,
    checkOutTime: listing?.defaultCheckOutTime || null,
    timezone: listing?.timezone || null,
    guests: guestCounts(reservation),
    guestFirstName: guest?.firstName || null,
  };
}

module.exports = {
  searchByCode,
  getGuest,
  loadGatedReservation,
  assertGuestAccess,
  lastNameMatches,
  getConversationId,
  loadPayment,
  shapeReservation,
  ARRIVAL_STATUSES,
  NO_MATCH,
};
