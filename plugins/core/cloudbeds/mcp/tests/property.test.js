import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch } = require("./harness");
const { hotels, hotelDetails } = require("./fixtures");
const { registerPropertyTools } = require("../tools/property");
const { resetPropertyCache } = require("../lib/property");
const { timing } = require("../lib/client");

let server;
beforeEach(() => {
  process.env.CLOUDBEDS_ACCESS_TOKEN = "cbat_test";
  delete process.env.CLOUDBEDS_PROPERTY_ID;
  resetPropertyCache();
  timing.sleep = async () => {};
  server = createFakeServer();
  registerPropertyTools(server);
});

describe("cloudbeds_get_property_info", () => {
  it("returns the hotel's details, policies and amenities", async () => {
    const { calls } = mockFetch([
      { path: "/api/v1.3/getHotels", reply: () => hotels() },
      { path: "/api/v1.3/getHotelDetails", reply: () => hotelDetails() },
    ]);
    const res = await server.call("cloudbeds_get_property_info");
    expect(res.isError).toBe(false);
    const p = res.data.property;
    expect(p).toMatchObject({
      propertyId: "200001",
      name: "Pousada Mar Azul",
      checkInTime: "14:00",
      checkOutTime: "11:00",
      currency: "BRL",
      timeZone: "America/Sao_Paulo",
      bookingUrl: "https://hotels.cloudbeds.com/reservation/abc123",
      address: "Rua das Ondas 10, Florianópolis, SC, 88000-000, BR",
      lateCheckOut: { allowed: true, charge: "50% of the nightly rate" },
      fullPaymentBeforeCheckIn: false,
      amenities: ["Free WiFi", "Parking", "Breakfast"],
    });
    expect(p.termsAndConditions).toBe("No smoking.\nPets & children welcome.");
    expect(p.description).toBe("Ten rooms by the beach.");
    expect(res.data.summary).toBe(
      "Pousada Mar Azul, check-in from 14:00, check-out by 11:00, times in America/Sao_Paulo.",
    );
    // The single property the key covers is used for the details call and the header.
    const detailsCall = calls.find((c) => c.path === "/api/v1.3/getHotelDetails");
    expect(detailsCall.query.get("propertyID")).toBe("200001");
    expect(detailsCall.init.headers["X-PROPERTY-ID"]).toBe("200001");
  });

  it("caches the details between calls", async () => {
    const { calls } = mockFetch([
      { path: "/api/v1.3/getHotels", reply: () => hotels() },
      { path: "/api/v1.3/getHotelDetails", reply: () => hotelDetails() },
    ]);
    await server.call("cloudbeds_get_property_info");
    await server.call("cloudbeds_get_property_info");
    expect(calls).toHaveLength(2);
  });

  it("asks for the Property ID when the key covers several properties", async () => {
    mockFetch([
      {
        path: "/api/v1.3/getHotels",
        reply: () => ({
          success: true,
          data: [...hotels().data, { ...hotels().data[0], propertyID: "200002" }],
        }),
      },
    ]);
    const res = await server.call("cloudbeds_get_property_info");
    expect(res.isError).toBe(true);
    expect(JSON.parse(res.text)).toMatchObject({ code: "INTERNAL" });
    expect(res.text).toMatch(/covers 2 properties.*Property ID/);
  });

  it("uses the configured property of an organisation key", async () => {
    process.env.CLOUDBEDS_PROPERTY_ID = "200001";
    const { calls } = mockFetch([
      { path: "/api/v1.3/getHotels", reply: () => hotels() },
      { path: "/api/v1.3/getHotelDetails", reply: () => hotelDetails() },
    ]);
    const res = await server.call("cloudbeds_get_property_info");
    expect(res.isError).toBe(false);
    expect(calls[0].query.get("propertyIDs")).toBe("200001");
  });

  it("reports a rejected connection", async () => {
    mockFetch([
      {
        path: "/api/v1.3/getHotels",
        reply: () => ({ status: 401, body: { error: "access_denied" } }),
      },
    ]);
    const res = await server.call("cloudbeds_get_property_info");
    expect(JSON.parse(res.text)).toMatchObject({ code: "AUTH_FAILED" });
  });
});
