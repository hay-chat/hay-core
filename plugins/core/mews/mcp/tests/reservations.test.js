import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { IDS, OP, reservation, customer, mewsRoutes } = require("./fixtures");
const { createFakeServer, mockFetch, verified, NOBODY, STAFF } = require("./harness");
const { registerReservationTools } = require("../tools/reservations");
const { reservationNumberFrom } = require("../lib/reservations");
const { clearPropertyCache } = require("../lib/property");

function server() {
  const s = createFakeServer();
  registerReservationTools(s);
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

describe("mews_find_reservation", () => {
  it("opens the reservation with the matching last name and summarises it", async () => {
    const { calls } = mockFetch(mewsRoutes());
    const res = await server().call(
      "mews_find_reservation",
      { reservation_number: "#4821", last_name: " souza " },
      NOBODY,
    );
    expect(res.isError).toBe(false);
    const r = res.data.reservations[0];
    expect(r).toMatchObject({
      number: "4821",
      state: "Confirmed",
      guestName: "Ana Souza",
      arrival: "2030-01-10",
      departure: "2030-01-13",
      nights: 3,
      checkIn: "2030-01-10 15:00",
      checkOut: "2030-01-13 11:00",
      checkInFrom: "15:00",
      checkOutBy: "11:00",
      timeZone: "Europe/London",
      guests: 2,
      roomType: "Double Room",
      rate: "Flexible",
    });
    expect(r.stateMeaning).toMatch(/Confirmed/);
    // Open + Closed items count, cancelled ones do not; payments are negative in Mews.
    expect(r.balance).toMatchObject({ currency: "GBP", charges: "380.00", paid: "150.00", balanceDue: "230.00" });
    expect(res.data.summary).toMatch(/Reservation 4821/);
    const ops = calls.map((c) => c.path);
    expect(ops[0]).toBe(OP("reservations/getAll/2023-06-06"));
    expect(calls[0].body).toMatchObject({ Numbers: ["4821"], Limitation: { Count: 10 } });
    const orderCall = calls.find((c) => c.path === OP("orderItems/getAll"));
    expect(orderCall.body).toMatchObject({ ServiceOrderIds: [IDS.reservation], Currency: "GBP" });
    const payCall = calls.find((c) => c.path === OP("payments/getAll"));
    expect(payCall.body).toMatchObject({ ReservationIds: [IDS.reservation], States: ["Charged"] });
  });

  it("finds a reservation by the travel site's reference when the number is unknown", async () => {
    const { calls } = mockFetch(mewsRoutes({ byChannel: [reservation()] }));
    const res = await server().call("mews_find_reservation", { reservation_number: "TW48ZP", email: "ANA@example.com" }, NOBODY);
    expect(res.isError).toBe(false);
    expect(res.data.reservations[0].channelNumber).toBe("TW48ZP");
    expect(calls[1].body).toMatchObject({ ChannelNumbers: ["TW48ZP"] });
  });

  it("asks for the last name or email before looking anything up", async () => {
    const { calls } = mockFetch(mewsRoutes());
    const res = await server().call("mews_find_reservation", { reservation_number: "4821" }, NOBODY);
    expect(res.error).toMatchObject({ code: "PRECONDITION", details: { reason: "IDENTITY_REQUIRED" } });
    expect(calls).toHaveLength(0);
  });

  it("refuses a last name that does not match, without leaking anything", async () => {
    const { calls } = mockFetch(mewsRoutes());
    const res = await server().call("mews_find_reservation", { reservation_number: "4821", last_name: "Smith" }, NOBODY);
    expect(res.error).toMatchObject({ code: "NOT_FOUND", details: { reason: "NO_MATCH" } });
    expect(res.text).not.toMatch(/Souza|Ana|ana@example|2030/);
    // No balance was read for a guest who did not match.
    expect(calls.some((c) => c.path === OP("orderItems/getAll"))).toBe(false);
  });

  it("lets the verified guest open their own reservation without retyping anything", async () => {
    mockFetch(mewsRoutes());
    const res = await server().call("mews_find_reservation", { reservation_number: "4821" }, verified({ email: "ana@EXAMPLE.com" }));
    expect(res.isError).toBe(false);
  });

  it("keeps company reservations for the hotel team", async () => {
    mockFetch(mewsRoutes({ reservations: [reservation({ AccountType: "Company" })] }));
    const res = await server().call("mews_find_reservation", { reservation_number: "4821", last_name: "Souza" }, NOBODY);
    expect(res.error).toMatchObject({ code: "NOT_FOUND", details: { reason: "NO_MATCH" } });
    const staff = await server().call("mews_find_reservation", { reservation_number: "4821" }, STAFF);
    expect(staff.isError).toBe(false);
  });

  it("answers NOT_FOUND with guidance when no reservation has that number", async () => {
    mockFetch(mewsRoutes({ reservations: [] }));
    const res = await server().call("mews_find_reservation", { reservation_number: "9999", last_name: "Souza" }, NOBODY);
    expect(res.error.code).toBe("NOT_FOUND");
    expect(res.error.message).toMatch(/confirmation/);
  });

  // Regression: a wrong name and an unknown number used to get different answers, which told
  // a stranger which reservation numbers exist.
  it("gives the same answer for a wrong name, a company stay and an unknown number", async () => {
    const answer = async (routes, args, who = NOBODY) => {
      mockFetch(mewsRoutes(routes));
      const res = await server().call("mews_find_reservation", args, who);
      return { code: res.error.code, message: res.error.message.replace(/\d+/g, "N"), details: res.error.details };
    };
    const unknown = await answer({ reservations: [] }, { reservation_number: "9999", last_name: "Smith" });
    const wrongName = await answer({}, { reservation_number: "4821", last_name: "Smith" });
    const company = await answer({ reservations: [reservation({ AccountType: "Company" })] }, { reservation_number: "4821", last_name: "Souza" });
    expect(wrongName).toEqual(unknown);
    expect(company).toEqual(unknown);
    // A verified guest asking for a number that is not theirs, or that does not exist.
    const notTheirs = await answer({}, { reservation_number: "4821" }, verified({ email: "other@example.com" }));
    const missing = await answer({ reservations: [] }, { reservation_number: "9999" }, verified({ email: "other@example.com" }));
    expect(notTheirs).toEqual(missing);
    expect(notTheirs.details.reason).toBe("IDENTITY_REQUIRED");
  });

  it("rejects something that is not a reservation number", async () => {
    mockFetch(mewsRoutes());
    const res = await server().call("mews_find_reservation", { reservation_number: "my booking please", last_name: "Souza" }, NOBODY);
    expect(res.error.code).toBe("BAD_INPUT");
  });

  it("reports a revoked token as AUTH_FAILED", async () => {
    mockFetch([
      { method: "POST", path: OP("reservations/getAll/2023-06-06"), reply: () => ({ status: 401, body: { Message: "Invalid AccessToken" } }) },
    ]);
    const res = await server().call("mews_find_reservation", { reservation_number: "4821", last_name: "Souza" }, NOBODY);
    expect(res.error.code).toBe("AUTH_FAILED");
  });

  it("reports throttling as RATE_LIMITED", async () => {
    mockFetch([{ method: "POST", path: OP("reservations/getAll/2023-06-06"), reply: () => ({ status: 429, body: {} }) }]);
    const res = await server().call("mews_find_reservation", { reservation_number: "4821", last_name: "Souza" }, NOBODY);
    expect(res.error).toMatchObject({ code: "RATE_LIMITED", retryable: true });
  });
});

describe("mews_list_guest_reservations", () => {
  it("lists the verified guest's current and upcoming stays only", async () => {
    const past = reservation({ Id: "r-old", Number: "1000", ScheduledStartUtc: "2020-01-01T15:00:00Z", ScheduledEndUtc: "2020-01-02T11:00:00Z" });
    const { calls } = mockFetch(mewsRoutes({ reservations: [reservation(), past] }));
    const res = await server().call("mews_list_guest_reservations", {}, verified({ email: "ana@example.com" }));
    expect(res.isError).toBe(false);
    expect(res.data.reservations.map((r) => r.number)).toEqual(["4821"]);
    expect(res.data.reservations[0]).toMatchObject({ arrival: "2030-01-10", roomType: "Double Room" });
    const resCall = calls.find((c) => c.path === OP("reservations/getAll/2023-06-06"));
    expect(resCall.body).toMatchObject({ AccountIds: [IDS.customer] });
    expect(resCall.body.States).not.toContain("Canceled");
  });

  it("refuses to look up someone else's email for a verified guest", async () => {
    mockFetch(mewsRoutes());
    const res = await server().call("mews_list_guest_reservations", { email: "other@example.com" }, verified({ email: "ana@example.com" }));
    expect(res.error.code).toBe("PRECONDITION");
  });

  it("refuses an unverified caller", async () => {
    mockFetch(mewsRoutes());
    const res = await server().call("mews_list_guest_reservations", { email: "ana@example.com" }, NOBODY);
    expect(res.error.code).toBe("PRECONDITION");
  });

  it("answers NOT_FOUND when no profile has the email", async () => {
    mockFetch(mewsRoutes({ customers: [customer({ Email: "someone@example.com" })] }));
    const res = await server().call("mews_list_guest_reservations", { email: "ana@example.com" }, STAFF);
    expect(res.error.code).toBe("NOT_FOUND");
  });
});

describe("reservationNumberFrom", () => {
  it("accepts what guests type", () => {
    expect(reservationNumberFrom(" #4821 ")).toBe("4821");
    expect(reservationNumberFrom("Reservation no. 4821")).toBe("4821");
    expect(reservationNumberFrom("TW48ZP")).toBe("TW48ZP");
  });
});
