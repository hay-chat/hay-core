/**
 * Guesty-shaped fixtures and a route table for the fetch stub. Shapes follow
 * the Open API reference pages linked from lib/*.js.
 */

const RES_ID = "65aff36cbf774b59c718a0c7";
const GUEST_ID = "65aff36cbf774b59c718a0c8";
const LISTING_ID = "66054019764cbb000f37c450";
const OTHER_LISTING_ID = "66054019764cbb000f37c451";
const CONVERSATION_ID = "615997c2e74f61003015ab02";

const DOOR_CODE = "4711";
const KEY_CODE = "8080";
const STREET = "Rua das Flores 12, Lisboa";

function isoDay(offset) {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + offset);
  return d.toISOString().slice(0, 10);
}

/** A search hit from GET /reservations-v3/search. */
function reservation(overrides = {}) {
  const checkIn = overrides.checkInDateLocalized || isoDay(1);
  const checkOut = overrides.checkOutDateLocalized || isoDay(4);
  return {
    reservationId: RES_ID,
    confirmationCode: "HMABCD1234",
    status: "confirmed",
    guestId: GUEST_ID,
    checkIn: `${checkIn}T15:00:00.000Z`,
    checkOut: `${checkOut}T10:00:00.000Z`,
    checkInDateLocalized: checkIn,
    checkOutDateLocalized: checkOut,
    source: "airbnb2",
    channel: "airbnb2",
    createdAt: "2026-10-01T00:00:00.000Z",
    notes: { keyCode: KEY_CODE, other: "VIP, owner's friend" },
    channelMetadata: {
      merchantOfRecord: "CHANNEL",
      externalReservationId: "HMABCD1234",
      externalListingId: "123",
      createdAt: "2026-10-01T00:00:00.000Z",
      guestContact: {
        state: "temporary",
        phoneNumbers: ["+1 555 0100"],
        hasTemporaryPhoneNumbers: true,
        suggestedDoorCode: "0100",
        updatedAt: "2026-10-01T00:00:00.000Z",
      },
    },
    stay: [
      {
        listingId: LISTING_ID,
        checkIn: `${checkIn}T15:00:00.000Z`,
        checkOut: `${checkOut}T10:00:00.000Z`,
        checkInDateLocalized: checkIn,
        checkOutDateLocalized: checkOut,
        guestsCount: 3,
        numberOfGuests: { numberOfAdults: 2, numberOfChildren: 1, numberOfInfants: 0, numberOfPets: 0 },
      },
    ],
    ...overrides,
  };
}

const GUEST = {
  _id: GUEST_ID,
  firstName: "Ana",
  lastName: "Souza Lima",
  fullName: "Ana Souza Lima",
  email: "ana.x7f@guest.airbnb.com",
  emails: ["ana@example.com"],
  phone: "+55 11 98765-4321",
  phones: [],
};

const LISTING = {
  _id: LISTING_ID,
  title: "Alfama Sunset Loft",
  nickname: "ALF-01",
  propertyType: "Apartment",
  roomType: "Entire home/apartment",
  accommodates: 4,
  bedrooms: 2,
  beds: 3,
  bathrooms: 1,
  timezone: "Europe/Lisbon",
  defaultCheckInTime: "15:00",
  defaultCheckOutTime: "11:00",
  address: { full: STREET, street: "Rua das Flores 12", city: "Lisboa", country: "Portugal", apartment: "3B" },
  terms: { minNights: 2, maxNights: 30, cancellation: "moderate" },
  amenities: ["Wireless Internet", "Air conditioning", "Kitchen"],
  publicDescription: {
    summary: "Bright loft with river views.",
    space: "Two bedrooms, open kitchen.",
    access: `Lockbox by the door, code ${DOOR_CODE}.`,
    neighborhood: "Alfama, the old town.",
    transit: "Tram 28 stops outside.",
    notes: "Third floor, no lift.",
  },
  checkInInstructions: {
    primaryCheckIn: "Smart lock: enter your code and press the check key.",
    alternativeCheckIn: "Key in the lockbox.",
    notes: "Ring 3B if anything fails.",
    pictureUrls: ["https://img.example/door.jpg"],
  },
  prices: { basePrice: 120, currency: "EUR", cleaningFee: 50 },
};

const OTHER_LISTING = {
  _id: OTHER_LISTING_ID,
  title: "Alfama River Studio",
  accommodates: 2,
  bedrooms: 1,
  address: { full: "Rua Outra 1, Lisboa", city: "Lisboa", country: "Portugal" },
};

/** Pick the requested top-level fields, like Guesty's `fields` projection. */
function project(listing, fields) {
  if (!fields) return listing;
  const out = { _id: listing._id };
  for (const f of String(fields).split(" ")) if (f in listing) out[f] = listing[f];
  return out;
}

function quote(overrides = {}) {
  return {
    _id: "675893fc754a15b1234cf325",
    expiresAt: "2026-12-08T19:18:20.540Z",
    status: "valid",
    rates: {
      ratePlans: [
        {
          ratePlan: { name: "Strict", cancellationPolicy: "strict" },
          notApplicable: { active: false, minNights: false, hardBlocked: false },
          money: {
            money: {
              currency: "EUR",
              subTotalPrice: 410,
              totalTaxes: 20,
              invoiceItems: [
                { title: "Accommodation fare", amount: 360 },
                { title: "Cleaning fee", amount: 50 },
                { title: "City tax", amount: 20 },
              ],
            },
          },
          days: [{ currency: "EUR" }],
        },
        {
          ratePlan: { name: "Flexible", cancellationPolicy: "flexible" },
          notApplicable: null,
          money: { money: { currency: "EUR", subTotalPrice: 450, totalTaxes: 20, invoiceItems: [] } },
        },
        {
          ratePlan: { name: "Weekly" },
          notApplicable: { minNights: true },
          money: { money: { currency: "EUR", subTotalPrice: 300, totalTaxes: 0 } },
        },
      ],
    },
    ...overrides,
  };
}

/** A minified calendar day; `blocks` holds only the block types that are on. */
function day(date, overrides = {}) {
  return { date, price: 120, minNights: 2, blocks: {}, cta: false, ctd: false, ...overrides };
}

/**
 * Route table for the fetch stub. Options replace parts of the account:
 * reservations, guest, listings, codes, balance, folio, calendar, quote.
 */
function guestyRoutes(opts = {}) {
  const reservations = opts.reservations ?? [reservation()];
  const guest = opts.guest === undefined ? GUEST : opts.guest;
  const listings = opts.listings ?? [LISTING, OTHER_LISTING];
  return [
    {
      method: "POST",
      path: "/oauth2/token",
      reply: () => ({ access_token: "tok-renewed", expires_in: 86400, token_type: "Bearer" }),
    },
    {
      path: "/v1/reservations-v3/search",
      reply: (ctx) => {
        const codes = String(ctx.query.get("filter[confirmationCode]") || "").split(",");
        return {
          results: reservations.filter((r) => codes.includes(r.confirmationCode)),
          pagination: { skip: 0, limit: 5, hasMore: false },
        };
      },
    },
    {
      path: "/v1/reservations-v3",
      reply: (ctx) =>
        reservations
          .filter((r) => r.reservationId === ctx.query.get("reservationIds"))
          .map((r) => ({
            _id: r.reservationId,
            confirmationCode: r.confirmationCode,
            conversationId: opts.conversationId === undefined ? CONVERSATION_ID : opts.conversationId,
          })),
    },
    {
      path: /^\/v1\/guests-crud\/[a-f0-9]+$/,
      reply: () => (guest ? guest : { status: 404, body: { error: { message: "Guest not found" } } }),
    },
    {
      path: /^\/v1\/listings\/[a-f0-9]+$/,
      reply: (ctx) => {
        const l = listings.find((x) => ctx.path.endsWith(x._id));
        return l ? project(l, ctx.query.get("fields")) : { status: 404, body: { message: "Listing not found" } };
      },
    },
    {
      path: "/v1/listings",
      reply: (ctx) => {
        if (ctx.query.get("available")) return { results: opts.available ?? [LISTING] };
        const q = String(ctx.query.get("q") || "").toLowerCase();
        const found = q
          ? listings.filter((l) =>
              [l.title, l.address?.full].some((s) => String(s || "").toLowerCase().includes(q)),
            )
          : listings;
        return { results: found.slice(0, Number(ctx.query.get("limit") || 25)) };
      },
    },
    {
      path: "/v1/properties/house-rules/",
      reply: () =>
        opts.houseRules ?? [
          {
            petsAllowed: false,
            smokingAllowed: false,
            partiesAllowed: false,
            suitableForChildren: true,
            quietHours: { set: true, start: "22:00", end: "08:00" },
            additionalRules: "Shoes off inside.",
          },
        ],
    },
    {
      path: "/v1/guest-code",
      reply: () =>
        opts.codes ?? {
          codes: [
            { code: DOOR_CODE, purpose: "GUEST", status: "active", startsAt: null, endsAt: null, lockIds: ["l1"] },
            { code: "9999", purpose: "GUEST_BACKUP", status: "active", startsAt: null, endsAt: null, lockIds: ["l1"] },
          ],
          locks: [],
        },
    },
    {
      path: /^\/v1\/accounting-api\/reservations\/[a-f0-9]+\/balance$/,
      reply: () => opts.balance ?? { status: 403, body: { error: { message: "Accounting feature flow disabled", status: 403 } } },
    },
    {
      path: "/v1/guest-folio/overview",
      reply: () =>
        opts.folio ?? { results: [{ reservationId: RES_ID, currency: "EUR", subTotalPrice: 410, totalTaxes: 20 }], notFound: [] },
    },
    {
      path: /^\/v1\/availability-pricing\/api\/calendar\/listings\/minified\/[a-f0-9]+$/,
      reply: (ctx) => opts.calendar?.(ctx) ?? { days: { calendar: [] } },
    },
    { method: "POST", path: "/v1/quotes", reply: () => opts.quote ?? quote() },
    {
      method: "POST",
      path: /^\/v1\/reservations-v3\/[a-f0-9]+\/comments$/,
      reply: (ctx) => ({ _id: "c1", reservationId: RES_ID, body: ctx.body.body }),
    },
    {
      method: "POST",
      path: /^\/v1\/communication\/conversations\/[a-f0-9]+\/posts$/,
      reply: (ctx) => ({ status: 200, data: [{ _id: "p1", body: ctx.body.body, module: ctx.body.module }] }),
    },
    {
      method: "POST",
      path: "/v1/tasks-open-api/create-single-task",
      reply: (ctx) => ({ _id: "task-1", ...ctx.body }),
    },
  ];
}

module.exports = {
  RES_ID,
  GUEST_ID,
  LISTING_ID,
  OTHER_LISTING_ID,
  CONVERSATION_ID,
  DOOR_CODE,
  KEY_CODE,
  STREET,
  GUEST,
  LISTING,
  OTHER_LISTING,
  isoDay,
  reservation,
  quote,
  day,
  guestyRoutes,
};
