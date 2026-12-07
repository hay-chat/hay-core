/**
 * Mews Connector API fixtures shaped like the documented responses
 * (https://docs.mews.com/connector-api/operations/...), plus a route table for the fetch stub.
 * Tokens here are fake test values, not the public demo tokens.
 */

process.env.MEWS_CLIENT_TOKEN = "client-token-SECRET-123456";
process.env.MEWS_ACCESS_TOKEN = "access-token-SECRET-654321";
process.env.MEWS_CLIENT_NAME = "Test Client 1.0.0";
process.env.MEWS_API_BASE = "https://api.mews-demo.com";

const IDS = {
  enterprise: "851df8c8-90f2-4c4a-8e01-a4fc46b25178",
  service: "bd26d8db-86da-4f96-9efc-e5a4654a4a94",
  restaurant: "fc79a518-bc69-45b8-93bd-83326201bd14",
  double: "773d5e42-de1e-43a0-9ce6-f940faf2303f",
  suite: "a0a7a5c5-c4ef-494a-8b34-6cca97629076",
  rateFlex: "ed4b660b-19d0-434b-9360-a4de2ea42eda",
  rateNonRef: "c9a1c2d4-1111-4b2b-9e9e-000000000002",
  ratePrivate: "c9a1c2d4-1111-4b2b-9e9e-000000000003",
  adult: "1f67644f-052d-4863-acdf-ae1600c60ca0",
  child: "ab58c939-be30-4a60-8f75-ae1600c60c9f",
  customer: "fadd5bb6-b428-45d5-94f8-fd0d89fece6d",
  reservation: "0f515589-99b4-423d-b83a-b237009f0509",
};

const OP = (op) => `/api/connector/v1/${op}`;

function enterprise(overrides = {}) {
  return {
    Id: IDS.enterprise,
    Name: "Connector API Hotel",
    TimeZoneIdentifier: "Europe/London",
    Pricing: "Gross",
    Phone: "+44 20 0000 0000",
    Email: "hotel@example.com",
    WebsiteUrl: "https://hotel.example.com",
    IsPortfolio: false,
    Currencies: [
      { Currency: "GBP", IsDefault: true, IsEnabled: true },
      { Currency: "EUR", IsDefault: false, IsEnabled: true },
    ],
    Address: { Line1: "1 High Street", Line2: null, City: "London", PostalCode: "N1 1AA", CountryCode: "GB" },
    AccountingConfiguration: { Iban: "GB00BANK00000000000000", BankName: "Bank" },
    ...overrides,
  };
}

function services() {
  return [
    {
      Id: IDS.restaurant,
      IsActive: true,
      Names: { "en-GB": "Restaurant" },
      Ordering: 0,
      Data: { Discriminator: "Additional", Value: {} },
    },
    {
      Id: IDS.service,
      IsActive: true,
      Names: { "en-GB": "Accommodation" },
      Ordering: 1,
      Data: {
        Discriminator: "Bookable",
        Value: { StartOffset: "P0M0DT15H0M0S", EndOffset: "P0M0DT11H0M0S", TimeUnitPeriod: "Day" },
      },
    },
  ];
}

const ROOM_TYPES = [
  { Id: IDS.double, IsActive: true, Names: { "en-GB": "Double Room" }, Descriptions: {}, Capacity: 2, ExtraCapacity: 0, Ordering: 1 },
  { Id: IDS.suite, IsActive: true, Names: { "en-GB": "Junior Suite" }, Descriptions: { "en-GB": "Sofa bed" }, Capacity: 2, ExtraCapacity: 1, Ordering: 2 },
];

const RATES = [
  { Id: IDS.rateNonRef, IsActive: true, IsEnabled: true, IsPublic: true, IsDefault: false, Names: { "en-GB": "Non-refundable" } },
  { Id: IDS.rateFlex, IsActive: true, IsEnabled: true, IsPublic: true, IsDefault: true, Names: { "en-GB": "Flexible" } },
  { Id: IDS.ratePrivate, IsActive: true, IsEnabled: true, IsPublic: false, IsDefault: false, Names: { "en-GB": "Corporate" } },
];

function customer(overrides = {}) {
  return {
    Id: IDS.customer,
    FirstName: "Ana",
    LastName: "Souza",
    SecondLastName: null,
    Email: "ana@example.com",
    Phone: "+44 7700 900123",
    ...overrides,
  };
}

function reservation(overrides = {}) {
  return {
    Id: IDS.reservation,
    ServiceId: IDS.service,
    AccountId: IDS.customer,
    AccountType: "Customer",
    Number: "4821",
    ChannelNumber: "TW48ZP",
    State: "Confirmed",
    Origin: "Distributor",
    RateId: IDS.rateFlex,
    RequestedResourceCategoryId: IDS.double,
    ScheduledStartUtc: "2030-01-10T15:00:00Z",
    ScheduledEndUtc: "2030-01-13T11:00:00Z",
    ActualStartUtc: null,
    ActualEndUtc: null,
    CancelledUtc: null,
    Options: { OwnerCheckedIn: false },
    PersonCounts: [{ AgeCategoryId: IDS.adult, Count: 2 }],
    ...overrides,
  };
}

function amount(gross, currency = "GBP") {
  return { Currency: currency, GrossValue: gross, NetValue: +(gross / 1.2).toFixed(2), TaxValues: [] };
}

/**
 * Route table for a property with one Accommodation service.
 * `opts.reservations` → what a Numbers lookup returns; `opts.byChannel` → ChannelNumbers lookup.
 */
function mewsRoutes(opts = {}) {
  const {
    ent = enterprise(),
    reservations = [reservation()],
    byChannel = [],
    customers = [customer()],
    availability = { [IDS.double]: [3, 2, 1], [IDS.suite]: [1, 0, 2] },
    orderItems = [
      { AccountingState: "Open", Amount: amount(360) },
      { AccountingState: "Closed", Amount: amount(20) },
      { AccountingState: "Canceled", Amount: amount(999) },
    ],
    payments = [{ AccountingState: "Closed", State: "Charged", Amount: amount(-150) }],
    extra = [],
  } = opts;
  const nightly = (prices) =>
    prices.map((g) => amount(g));
  return [
    ...extra,
    { method: "POST", path: OP("configuration/get"), reply: () => ({ NowUtc: "2026-12-07T10:00:00Z", Enterprise: ent }) },
    { method: "POST", path: OP("services/getAll"), reply: () => ({ Services: services(), Cursor: null }) },
    { method: "POST", path: OP("resourceCategories/getAll"), reply: () => ({ ResourceCategories: ROOM_TYPES, Cursor: null }) },
    { method: "POST", path: OP("rates/getAll"), reply: () => ({ Rates: RATES, Cursor: null }) },
    {
      method: "POST",
      path: OP("ageCategories/getAll"),
      reply: () => ({
        AgeCategories: [
          { Id: IDS.adult, Classification: "Adult", Names: { "en-GB": "Adults" } },
          { Id: IDS.child, Classification: "Child", Names: { "en-GB": "Children" } },
        ],
        Cursor: null,
      }),
    },
    {
      method: "POST",
      path: OP("reservations/getAll/2023-06-06"),
      reply: ({ body }) => {
        if (body.Numbers) return { Reservations: reservations.filter((r) => body.Numbers.includes(r.Number)), Cursor: null };
        if (body.ChannelNumbers) return { Reservations: byChannel, Cursor: null };
        if (body.AccountIds) return { Reservations: reservations.filter((r) => body.AccountIds.includes(r.AccountId)), Cursor: null };
        return { Reservations: [], Cursor: null };
      },
    },
    {
      method: "POST",
      path: OP("customers/getAll"),
      reply: ({ body }) => ({
        Customers: customers.filter(
          (c) =>
            (body.CustomerIds && body.CustomerIds.includes(c.Id)) ||
            (body.Emails && body.Emails.map((e) => e.toLowerCase()).includes(String(c.Email).toLowerCase())),
        ),
        Cursor: null,
      }),
    },
    { method: "POST", path: OP("orderItems/getAll"), reply: () => ({ OrderItems: orderItems, Cursor: null }) },
    { method: "POST", path: OP("payments/getAll"), reply: () => ({ Payments: payments, Cursor: null }) },
    {
      method: "POST",
      path: OP("services/getAvailability"),
      reply: () => ({
        TimeUnitStartsUtc: [],
        CategoryAvailabilities: Object.entries(availability).map(([CategoryId, Availabilities]) => ({ CategoryId, Availabilities })),
      }),
    },
    {
      method: "POST",
      path: OP("rates/getPricing"),
      reply: ({ body }) => ({
        Currency: "GBP",
        CategoryPrices:
          body.RateId === IDS.rateFlex
            ? [
                { CategoryId: IDS.double, AmountPrices: nightly([120, 120, 140]) },
                { CategoryId: IDS.suite, AmountPrices: nightly([200, 200, 220]) },
              ]
            : [{ CategoryId: IDS.double, AmountPrices: nightly([100, 100, 110]) }],
      }),
    },
  ];
}

module.exports = { IDS, OP, enterprise, services, customer, reservation, amount, mewsRoutes, ROOM_TYPES, RATES };
