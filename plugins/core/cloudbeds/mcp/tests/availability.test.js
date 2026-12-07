import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch } = require("./harness");
const { D, hotels, hotelDetails, availability } = require("./fixtures");
const { registerAvailabilityTools } = require("../tools/availability");
const { resetPropertyCache } = require("../lib/property");
const { timing } = require("../lib/client");
const { addDays } = require("../lib/format");

let server;
beforeEach(() => {
  process.env.CLOUDBEDS_ACCESS_TOKEN = "cbat_test";
  delete process.env.CLOUDBEDS_PROPERTY_ID;
  resetPropertyCache();
  timing.sleep = async () => {};
  server = createFakeServer();
  registerAvailabilityTools(server);
});

const routes = (availabilityReply = () => availability()) => [
  { path: "/api/v1.3/getHotels", reply: () => hotels() },
  { path: "/api/v1.3/getHotelDetails", reply: () => hotelDetails() },
  { path: "/api/v1.3/getAvailableRoomTypes", reply: availabilityReply },
];

describe("cloudbeds_check_availability", () => {
  it("quotes free room types for the stay, cheapest first", async () => {
    const { calls } = mockFetch(routes());
    const res = await server.call("cloudbeds_check_availability", {
      check_in: D.A_IN,
      check_out: D.A_OUT,
      adults: 2,
    });
    expect(res.isError).toBe(false);
    const q = calls.find((c) => c.path === "/api/v1.3/getAvailableRoomTypes").query;
    expect(Object.fromEntries(q)).toEqual({
      propertyID: "200001",
      propertyIDs: "200001",
      startDate: D.A_IN,
      endDate: D.A_OUT,
      rooms: "1",
      adults: "2",
      children: "0",
      detailedRates: "true",
    });
    expect(res.data.available.map((o) => o.roomType)).toEqual([
      "Double Standard",
      "Suite Vista Mar",
    ]);
    expect(res.data.available[1]).toMatchObject({
      roomTypeId: "11",
      description: "Sea view, king bed.",
      roomsLeft: 1,
      ratePlan: "Flexible",
      totalForStay: "900.00 BRL",
      nightlyRates: [`${D.A_IN}: 450.00 BRL`, `${D.A_MID}: 450.00 BRL`],
      features: ["Balcony"],
    });
    expect(res.data.summary).toBe(
      `Free for 2 adults, ${D.A_IN} to ${D.A_OUT} (2 nights): Double Standard 500.00 BRL; ` +
        "Suite Vista Mar 900.00 BRL (total for the stay).",
    );
    expect(res.data.next).toMatch(/hotels\.cloudbeds\.com\/reservation\/abc123/);
  });

  it("takes nights instead of check_out and narrows by room type name", async () => {
    const { calls } = mockFetch(routes());
    const res = await server.call("cloudbeds_check_availability", {
      check_in: D.A_IN,
      nights: "2",
      adults: "2",
      children: 1,
      room_type: "vista",
    });
    const q = calls.find((c) => c.path === "/api/v1.3/getAvailableRoomTypes").query;
    expect(q.get("endDate")).toBe(D.A_OUT);
    expect(q.get("children")).toBe("1");
    expect(res.data.available.map((o) => o.roomType)).toEqual(["Suite Vista Mar"]);
    expect(res.data.summary).toMatch(/^Free for 2 adults and 1 child,/);
  });

  it("says when nothing is free and suggests next steps", async () => {
    mockFetch(routes(() => ({ success: true, data: [] })));
    const res = await server.call("cloudbeds_check_availability", {
      check_in: D.A_IN,
      check_out: D.A_OUT,
    });
    expect(res.data.available).toEqual([]);
    expect(res.data.summary).toMatch(/^Nothing is free for 1 adult/);
    expect(res.data.next).toMatch(/other dates/);
  });

  it("refuses past and backwards dates without calling Cloudbeds for rates", async () => {
    const { calls } = mockFetch(routes());
    const past = await server.call("cloudbeds_check_availability", {
      check_in: addDays(D.today, -3),
      nights: 1,
    });
    expect(JSON.parse(past.text)).toMatchObject({ code: "BAD_INPUT" });
    expect(past.text).toMatch(/in the past/);
    const backwards = await server.call("cloudbeds_check_availability", {
      check_in: D.A_OUT,
      check_out: D.A_IN,
    });
    expect(backwards.text).toMatch(/check_out must be after check_in/);
    const fuzzy = await server.call("cloudbeds_check_availability", { check_in: "next friday" });
    expect(fuzzy.text).toMatch(/YYYY-MM-DD/);
    expect(calls.some((c) => c.path === "/api/v1.3/getAvailableRoomTypes")).toBe(false);
  });

  it("passes on Cloudbeds' refusal of a promo code", async () => {
    mockFetch(routes(() => ({ success: false, message: "Invalid promo code" })));
    const res = await server.call("cloudbeds_check_availability", {
      check_in: D.A_IN,
      nights: 1,
      promo_code: "NOPE",
    });
    expect(JSON.parse(res.text)).toMatchObject({
      code: "PROVIDER_REFUSED",
      message: "Cloudbeds refused: Invalid promo code",
    });
  });

  it("reports rate limiting after retries", async () => {
    mockFetch(routes(() => ({ status: 429, body: {}, headers: { "retry-after": "1" } })));
    const res = await server.call("cloudbeds_check_availability", {
      check_in: D.A_IN,
      nights: 1,
    });
    expect(JSON.parse(res.text)).toMatchObject({ code: "RATE_LIMITED", retryable: true });
  });
});
