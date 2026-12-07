import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { IDS, OP, enterprise, mewsRoutes } = require("./fixtures");
const { createFakeServer, mockFetch } = require("./harness");
const { registerPropertyTools } = require("../tools/property");
const { clearPropertyCache } = require("../lib/property");
const { localMidnightUtc, durationMs, clockTime } = require("../lib/format");

function server() {
  const s = createFakeServer();
  registerPropertyTools(s);
  return s;
}

beforeEach(() => {
  clearPropertyCache();
  vi.spyOn(globalThis, "setTimeout").mockImplementation((fn) => {
    fn();
    return 0;
  });
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe("mews_get_property_info", () => {
  it("returns the hotel's facts and check-in times, and no bank details", async () => {
    mockFetch(mewsRoutes());
    const res = await server().call("mews_get_property_info", {});
    expect(res.isError).toBe(false);
    expect(res.data).toMatchObject({
      name: "Connector API Hotel",
      phone: "+44 20 0000 0000",
      timeZone: "Europe/London",
      stayService: "Accommodation",
      checkInFrom: "15:00",
      checkOutBy: "11:00",
      currencies: ["GBP", "EUR"],
      pricesIncludeTax: true,
    });
    expect(res.data.address.city).toBe("London");
    expect(res.data.roomTypes).toEqual([
      { name: "Double Room", description: null, maxGuests: 2 },
      { name: "Junior Suite", description: "Sofa bed", maxGuests: 3 },
    ]);
    expect(res.text).not.toMatch(/Iban|GB00BANK/);
  });

  it("uses the stay service named in the settings", async () => {
    process.env.MEWS_SERVICE_NAME = "accommodation";
    mockFetch(mewsRoutes());
    const res = await server().call("mews_get_property_info", {});
    delete process.env.MEWS_SERVICE_NAME;
    expect(res.data.stayService).toBe("Accommodation");
  });

  it("maps an auth failure", async () => {
    mockFetch([{ method: "POST", path: OP("configuration/get"), reply: () => ({ status: 401, body: {} }) }]);
    const res = await server().call("mews_get_property_info", {});
    expect(res.error.code).toBe("AUTH_FAILED");
  });
});

describe("mews_check_availability", () => {
  it("lists room types free every night with public-rate prices for the stay", async () => {
    const { calls } = mockFetch(mewsRoutes());
    const res = await server().call("mews_check_availability", { arrival: "2030-01-10", departure: "2030-01-13", adults: 2 });
    expect(res.isError).toBe(false);
    expect(res.data.nights).toBe(3);
    expect(res.data.available).toHaveLength(1);
    const double = res.data.available[0];
    expect(double).toMatchObject({ roomType: "Double Room", roomsLeft: 1, maxGuests: 2 });
    // Default public rate first; the private rate is never priced.
    expect(double.rates.map((r) => r.rate)).toEqual(["Flexible", "Non-refundable"]);
    expect(double.rates[0]).toMatchObject({ total: "380.00", currency: "GBP", taxes: "included" });
    expect(res.data.unavailable).toEqual([{ roomType: "Junior Suite", reason: "no room left for every night" }]);
    expect(res.data.summary).toMatch(/from 310.00 GBP/);

    const avail = calls.find((c) => c.path === OP("services/getAvailability"));
    // London is UTC+0 in January: nights start at 00:00Z; the last night is the 12th.
    expect(avail.body).toMatchObject({
      ServiceId: IDS.service,
      FirstTimeUnitStartUtc: "2030-01-10T00:00:00.000Z",
      LastTimeUnitStartUtc: "2030-01-12T00:00:00.000Z",
    });
    const priced = calls.filter((c) => c.path === OP("rates/getPricing")).map((c) => c.body.RateId);
    expect(priced).not.toContain(IDS.ratePrivate);
  });

  it("respects party size and the room type asked for", async () => {
    mockFetch(mewsRoutes({ availability: { [IDS.double]: [1, 1, 1], [IDS.suite]: [1, 1, 1] } }));
    const res = await server().call("mews_check_availability", { arrival: "2030-01-10", nights: 3, adults: 2, children: 1 });
    expect(res.data.available.map((o) => o.roomType)).toEqual(["Junior Suite"]);
    expect(res.data.unavailable[0]).toMatchObject({ roomType: "Double Room", reason: "fits at most 2 guests" });

    const only = await server().call("mews_check_availability", { arrival: "2030-01-10", nights: 3, room_type: "suite" });
    expect(only.data.available.map((o) => o.roomType)).toEqual(["Junior Suite"]);
  });

  it("returns candidates for an unknown room type instead of guessing", async () => {
    mockFetch(mewsRoutes());
    const res = await server().call("mews_check_availability", { arrival: "2030-01-10", nights: 2, room_type: "penthouse" });
    expect(res.error.code).toBe("BAD_INPUT");
    expect(res.error.details.matches).toEqual(["Double Room", "Junior Suite"]);
  });

  it("says plainly when nothing is free", async () => {
    mockFetch(mewsRoutes({ availability: { [IDS.double]: [0, 1, 1], [IDS.suite]: [0, 0, 0] } }));
    const res = await server().call("mews_check_availability", { arrival: "2030-01-10", nights: 3 });
    expect(res.data.available).toEqual([]);
    expect(res.data.summary).toMatch(/Nothing free/);
  });

  it("quotes net prices for a net-priced property", async () => {
    mockFetch(mewsRoutes({ ent: enterprise({ Pricing: "Net" }) }));
    const res = await server().call("mews_check_availability", { arrival: "2030-01-10", nights: 3 });
    expect(res.data.available[0].rates[0]).toMatchObject({ total: "316.67", taxes: "excluded" });
  });

  it("rejects bad dates", async () => {
    mockFetch(mewsRoutes());
    const s = server();
    expect((await s.call("mews_check_availability", { arrival: "10/01/2030", nights: 2 })).error.code).toBe("BAD_INPUT");
    expect((await s.call("mews_check_availability", { arrival: "2030-01-10", departure: "2030-01-09" })).error.code).toBe("BAD_INPUT");
    expect((await s.call("mews_check_availability", { arrival: "2020-01-10", nights: 2 })).error.code).toBe("BAD_INPUT");
    expect((await s.call("mews_check_availability", { arrival: "2030-01-10" })).error.code).toBe("BAD_INPUT");
  });

  it("maps throttling on availability", async () => {
    const routes = mewsRoutes().filter((r) => r.path !== OP("services/getAvailability"));
    mockFetch([{ method: "POST", path: OP("services/getAvailability"), reply: () => ({ status: 429, body: {} }) }, ...routes]);
    const res = await server().call("mews_check_availability", { arrival: "2030-01-10", nights: 3 });
    expect(res.error.code).toBe("RATE_LIMITED");
  });
});

describe("time units", () => {
  it("converts local midnight to UTC across time zones and DST", () => {
    expect(new Date(localMidnightUtc("2030-07-10", "Europe/London")).toISOString()).toBe("2030-07-09T23:00:00.000Z");
    expect(new Date(localMidnightUtc("2030-01-10", "America/Sao_Paulo")).toISOString()).toBe("2030-01-10T03:00:00.000Z");
    expect(new Date(localMidnightUtc("2030-01-10", "Europe/Prague")).toISOString()).toBe("2030-01-09T23:00:00.000Z");
  });

  it("reads Mews offsets", () => {
    expect(clockTime(durationMs("P0M0DT15H0M0S"))).toBe("15:00");
    expect(clockTime(durationMs("PT14H30M"))).toBe("14:30");
    expect(durationMs("-PT2H")).toBe(-7200000);
    expect(durationMs("nonsense")).toBe(null);
  });
});
