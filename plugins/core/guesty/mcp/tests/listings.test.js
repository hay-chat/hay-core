import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch } = require("./harness");
const { guestyRoutes, isoDay, day, quote, LISTING, LISTING_ID, DOOR_CODE, STREET } = require("./fixtures");
const { registerListingTools } = require("../tools/listings");
const { resetToken, settings } = require("../lib/client");

process.env.GUESTY_ACCESS_TOKEN = "tok-env";
process.env.GUESTY_TOKEN_EXPIRES_AT = new Date(Date.now() + 20 * 3600 * 1000).toISOString();
process.env.GUESTY_CLIENT_ID = "client-id";
process.env.GUESTY_CLIENT_SECRET = "client-secret";
settings.retryDelayMs = 0;

let server;
beforeEach(() => {
  resetToken();
  server = createFakeServer();
  registerListingTools(server);
});

const FROM = isoDay(20);
const TO = isoDay(23);
const freeCalendar = () => ({
  days: { calendar: [0, 1, 2, 3].map((i) => day(isoDay(20 + i))) },
});

describe("guesty_get_listing_info", () => {
  it("answers from the public description, amenities and house rules", async () => {
    mockFetch(guestyRoutes());
    const res = await server.call("guesty_get_listing_info", { listing: "sunset loft" });
    expect(res.isError).toBe(false);
    expect(res.data).toMatchObject({
      listingId: LISTING_ID,
      title: "Alfama Sunset Loft",
      place: "Lisboa, Portugal",
      sleeps: 4,
      checkInTime: "15:00",
      minNights: 2,
      cancellationPolicy: "moderate",
      amenities: ["Wireless Internet", "Air conditioning", "Kitchen"],
      houseRules: { petsAllowed: false, quietHours: "22:00–08:00", additionalRules: "Shoes off inside." },
      nightlyFrom: { amount: 120, currency: "EUR" },
    });
    expect(res.data.summary).toContain("no pets");
    expect(res.data.description.transit).toBe("Tram 28 stops outside.");
  });

  it("never returns the street address, entry instructions or a code", async () => {
    mockFetch(guestyRoutes());
    const res = await server.call("guesty_get_listing_info", { listing: LISTING_ID });
    for (const secret of [STREET, "Rua das Flores", DOOR_CODE, "Lockbox", "Smart lock", "3B"]) {
      expect(res.text).not.toContain(secret);
    }
  });

  it("returns candidates instead of guessing when several properties match", async () => {
    mockFetch(guestyRoutes());
    const res = await server.call("guesty_get_listing_info", { listing: "Alfama" });
    expect(res.error.code).toBe("BAD_INPUT");
    expect(res.error.details.matches.map((m) => m.title)).toEqual(["Alfama Sunset Loft", "Alfama River Studio"]);
    expect(res.text).not.toContain("Rua");
  });

  it("does not confirm a listing from a guessed street address", async () => {
    mockFetch(guestyRoutes());
    const res = await server.call("guesty_get_listing_info", { listing: "Rua das Flores" });
    expect(res.error.code).toBe("NOT_FOUND");
    expect(res.text).not.toContain("Sunset");
  });

  it("uses the only property when none is named, and asks when there are several", async () => {
    mockFetch(guestyRoutes({ listings: [LISTING] }));
    expect((await server.call("guesty_get_listing_info", {})).data.title).toBe("Alfama Sunset Loft");
    mockFetch(guestyRoutes());
    expect((await server.call("guesty_get_listing_info", {})).error.code).toBe("BAD_INPUT");
  });

  it("reports an unknown listing id as NOT_FOUND", async () => {
    mockFetch(guestyRoutes());
    const res = await server.call("guesty_get_listing_info", { listing: "aaaaaaaaaaaaaaaaaaaaaaaa" });
    expect(res.error.code).toBe("NOT_FOUND");
  });

  it("maps a 401 on the listing to AUTH_FAILED", async () => {
    const routes = guestyRoutes();
    routes.unshift({ path: "/v1/listings", reply: () => ({ status: 401, body: {} }) });
    mockFetch(routes);
    const res = await server.call("guesty_get_listing_info", { listing: "loft" });
    expect(res.error.code).toBe("AUTH_FAILED");
  });
});

describe("guesty_check_availability", () => {
  it("quotes a free stay, cheapest bookable rate plan first", async () => {
    const { calls } = mockFetch(guestyRoutes({ calendar: freeCalendar }));
    const res = await server.call("guesty_check_availability", {
      listing: "sunset loft",
      checkIn: FROM,
      nights: 3,
      guests: 2,
    });
    expect(res.isError).toBe(false);
    expect(res.data).toMatchObject({ available: true, checkOut: TO, nights: 3, quoteId: quote()._id });
    expect(res.data.options.map((o) => [o.ratePlan, o.total])).toEqual([
      ["Strict", 430],
      ["Flexible", 470],
    ]);
    expect(res.data.options[0].breakdown).toContainEqual({ item: "Cleaning fee", amount: 50 });
    expect(res.data.summary).toContain("Total EUR 430.00 on the Strict rate");
    const cal = calls.find((c) => c.path.includes("/calendar/listings/minified/"));
    expect([cal.query.get("startDate"), cal.query.get("endDate")]).toEqual([FROM, TO]);
    const q = calls.find((c) => c.path === "/v1/quotes");
    expect(q.body).toMatchObject({
      listingId: LISTING_ID,
      checkInDateLocalized: FROM,
      checkOutDateLocalized: TO,
      guestsCount: 2,
      source: "OAPI",
      ignoreCalendar: false,
      ignoreTerms: false,
      ignoreBlocks: false,
    });
  });

  it("says which nights are taken and does not quote", async () => {
    const { calls } = mockFetch(
      guestyRoutes({
        calendar: () => ({
          days: { calendar: [day(isoDay(20)), day(isoDay(21), { blocks: { r: true } }), day(isoDay(22)), day(isoDay(23))] },
        }),
      }),
    );
    const res = await server.call("guesty_check_availability", { listing: LISTING_ID, checkIn: FROM, checkOut: TO });
    expect(res.data).toMatchObject({ available: false, takenNights: [isoDay(21)] });
    expect(res.data.summary).toContain("not available on");
    expect(calls.some((c) => c.path === "/v1/quotes")).toBe(false);
  });

  it("enforces the minimum stay and closed-to-arrival days", async () => {
    mockFetch(
      guestyRoutes({
        calendar: () => ({ days: { calendar: [day(FROM, { minNights: 3, cta: true }), day(isoDay(21))] } }),
      }),
    );
    const res = await server.call("guesty_check_availability", { listing: LISTING_ID, checkIn: FROM, nights: 1 });
    expect(res.data.available).toBe(false);
    expect(res.data.summary).toContain("minimum stay is 3 nights");
    expect(res.data.summary).toContain("no arrivals");
  });

  it("refuses more guests than the property sleeps before reading the calendar", async () => {
    const { calls } = mockFetch(guestyRoutes({ calendar: freeCalendar }));
    const res = await server.call("guesty_check_availability", { listing: LISTING_ID, checkIn: FROM, nights: 2, guests: 6 });
    expect(res.error).toMatchObject({ code: "PRECONDITION", details: { reason: "TOO_MANY_GUESTS" } });
    expect(calls.some((c) => c.path.includes("/calendar/"))).toBe(false);
  });

  it("rejects past or malformed dates", async () => {
    mockFetch(guestyRoutes({ calendar: freeCalendar }));
    expect((await server.call("guesty_check_availability", { listing: LISTING_ID, checkIn: isoDay(-3), nights: 2 })).error.code).toBe("BAD_INPUT");
    expect((await server.call("guesty_check_availability", { listing: LISTING_ID, checkIn: "14/03/2026", nights: 2 })).error.code).toBe("BAD_INPUT");
    expect((await server.call("guesty_check_availability", { listing: LISTING_ID, checkIn: FROM, checkOut: FROM })).error.code).toBe("BAD_INPUT");
  });

  it("turns a quote Guesty refuses into a PRECONDITION with its reason", async () => {
    mockFetch(
      guestyRoutes({
        calendar: freeCalendar,
        quote: { status: 400, body: { error: { message: "Listing is not available", code: "LISTING_IS_NOT_AVAILABLE" } } },
      }),
    );
    const res = await server.call("guesty_check_availability", { listing: LISTING_ID, checkIn: FROM, nights: 3 });
    expect(res.error).toMatchObject({ code: "PRECONDITION", details: { reason: "NOT_QUOTABLE" } });
    expect(res.error.message).toContain("Listing is not available");
  });

  it("lists free properties when no listing is named", async () => {
    const { calls } = mockFetch(guestyRoutes());
    const res = await server.call("guesty_check_availability", { checkIn: FROM, checkOut: TO, guests: 3 });
    expect(res.data.available).toEqual([
      { listingId: LISTING_ID, title: "Alfama Sunset Loft", place: "Lisboa, Portugal", sleeps: 4, bedrooms: 2, nightlyFrom: { amount: 120, currency: "EUR" } },
    ]);
    expect(JSON.parse(calls[0].query.get("available"))).toEqual({ checkIn: FROM, checkOut: TO, minOccupancy: 3 });
    expect(res.text).not.toContain(STREET);
  });

  it("maps a calendar outage to PROVIDER_DOWN after retries", async () => {
    const { calls } = mockFetch(guestyRoutes({ calendar: () => ({ status: 503, body: { message: "down" } }) }));
    const res = await server.call("guesty_check_availability", { listing: LISTING_ID, checkIn: FROM, nights: 2 });
    expect(res.error.code).toBe("PROVIDER_DOWN");
    expect(calls.filter((c) => c.path.includes("/calendar/"))).toHaveLength(4);
  });
});
