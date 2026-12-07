/**
 * Cloudbeds API v1.3 response shapes used by the tests, trimmed to the fields
 * the tools read (see https://developers.cloudbeds.com/reference/about-pms-api).
 * All data is invented. Dates are relative to today, so the tests never age.
 */

const { addDays, todayIn } = require("../lib/format");

const TODAY = todayIn("America/Sao_Paulo");
/** Stay dates: availability quotes (A_*) and the reservation (R_*). */
const D = {
  today: TODAY,
  A_IN: addDays(TODAY, 30),
  A_MID: addDays(TODAY, 31),
  A_OUT: addDays(TODAY, 32),
  R_IN: addDays(TODAY, 60),
  R_OUT: addDays(TODAY, 63),
};

const hotels = (overrides = {}) => ({
  success: true,
  data: [
    {
      propertyID: "200001",
      organizationID: "9",
      propertyName: "Pousada Mar Azul",
      propertyTimezone: "America/Sao_Paulo",
      propertyCurrency: [{ currencyCode: "BRL", currencySymbol: "R$", currencyPosition: "before" }],
      ...overrides,
    },
  ],
  count: 1,
  total: 1,
});

const hotelDetails = () => ({
  success: true,
  data: {
    propertyID: "200001",
    propertyName: "Pousada Mar Azul",
    propertyType: "Inn",
    propertyDescription: "<p>Ten rooms by the beach.</p>",
    propertyCurrency: { currencyCode: "BRL", currencySymbol: "R$" },
    propertyPhone: "+55 48 3333-0000",
    propertyEmail: "reservas@example.test",
    propertyWebsite: "https://maraazul.example.test",
    propertyBookingUrl: "https://hotels.cloudbeds.com/reservation/abc123",
    propertyAddress: {
      propertyAddress1: "Rua das Ondas 10",
      propertyAddress2: "",
      propertyCity: "Florianópolis",
      propertyState: "SC",
      propertyZip: "88000-000",
      propertyCountry: "BR",
    },
    propertyPolicy: {
      propertyCheckInTime: "14:00",
      propertyCheckOutTime: "11:00",
      propertyLateCheckOutAllowed: true,
      propertyLateCheckOutType: "percent",
      propertyLateCheckOutValue: "50",
      propertyTermsAndConditions: "<p>No smoking.</p><p>Pets &amp; children <b>welcome</b>.</p>",
      propertyFullPaymentBeforeCheckin: false,
    },
    propertyAmenities: ["Free WiFi", "Parking", "Breakfast"],
  },
});

const availability = () => ({
  success: true,
  data: [
    {
      propertyID: "200001",
      propertyCurrency: [{ currencyCode: "BRL" }],
      propertyRooms: [
        {
          roomTypeID: "11",
          roomTypeName: "Suite Vista Mar",
          roomTypeDescription: "<p>Sea view, king bed.</p>",
          maxGuests: 3,
          roomsAvailable: 1,
          roomRate: 900,
          ratePlanNamePublic: "Flexible",
          roomRateDetailed: [
            { date: D.A_IN, rate: 450 },
            { date: D.A_MID, rate: 450 },
          ],
          roomTypeFeatures: ["Balcony"],
        },
        {
          roomTypeID: "12",
          roomTypeName: "Double Standard",
          roomTypeDescription: "Queen bed.",
          maxGuests: 2,
          roomsAvailable: 4,
          roomRate: 500,
          roomRateDetailed: [
            { date: D.A_IN, rate: 250 },
            { date: D.A_MID, rate: 250 },
          ],
        },
        {
          roomTypeID: "13",
          roomTypeName: "Family Room",
          maxGuests: 4,
          roomsAvailable: 0,
          roomRate: 700,
        },
      ],
    },
  ],
  roomCount: 3,
  count: 1,
  total: 1,
});

/** A direct booking: 2 adults, one assigned room, partly paid. */
function reservation(overrides = {}) {
  return {
    propertyID: "200001",
    reservationID: "3UHQ0M3QXW",
    guestName: "Ana Souza",
    guestEmail: "ana@example.test",
    isAnonymized: false,
    status: "confirmed",
    source: "Website / Booking engine",
    thirdPartyIdentifier: "",
    startDate: D.R_IN,
    endDate: D.R_OUT,
    estimatedArrivalTime: "",
    total: 1350,
    balance: 900,
    balanceDetailed: { grandTotal: 1350, paid: 450 },
    guestList: {
      501: {
        guestID: "501",
        guestFirstName: "Ana",
        guestLastName: "Souza",
        guestEmail: "ana@example.test",
        guestPhone: "+55 48 99999-0001",
        guestAddress: "Rua Secreta 1",
        guestDocumentNumber: "123456789",
        isMainGuest: true,
      },
      502: {
        guestID: "502",
        guestFirstName: "Bruno",
        guestLastName: "Lima",
        guestEmail: "bruno@example.test",
        guestPhone: "+55 48 99999-0002",
        isMainGuest: false,
      },
    },
    assigned: [
      {
        reservationRoomID: "1",
        roomTypeName: "Suite Vista Mar",
        roomTypeID: "11",
        subReservationID: "3UHQ0M3QXW",
        roomName: "101",
        roomID: "11-1",
        startDate: D.R_IN,
        endDate: D.R_OUT,
        adults: "2",
        children: "0",
      },
    ],
    unassigned: [],
    cardsOnFile: [{ cardID: "c1", cardNumber: "4242", cardType: "visa" }],
    ...overrides,
  };
}

/** getReservationsWithRateDetails for the reservation above. */
function rateDetails(overrides = {}) {
  return {
    success: true,
    data: [
      {
        reservationID: "3UHQ0M3QXW",
        rooms: [
          {
            roomTypeID: "11",
            subReservationID: "3UHQ0M3QXW",
            rateID: "77",
            adults: "2",
            children: "0",
            roomCheckIn: D.R_IN,
            roomCheckOut: D.R_OUT,
            roomStatus: "not_checked_in",
          },
        ],
        ...overrides,
      },
    ],
  };
}

module.exports = { D, hotels, hotelDetails, availability, reservation, rateDetails };
