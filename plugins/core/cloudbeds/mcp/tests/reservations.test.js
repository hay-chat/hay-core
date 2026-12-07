import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch, verified, NOBODY, STAFF } = require("./harness");
const { D, hotels, reservation, rateDetails } = require("./fixtures");
const { registerReservationTools, cleanArrivalTime } = require("../tools/reservations");
const { resetPropertyCache } = require("../lib/property");
const { timing } = require("../lib/client");
const { addDays } = require("../lib/format");

const POLICY = "/smart-policies/v1/reservations/3UHQ0M3QXW/policy-information";

let server;
beforeEach(() => {
  process.env.CLOUDBEDS_ACCESS_TOKEN = "cbat_test";
  delete process.env.CLOUDBEDS_PROPERTY_ID;
  resetPropertyCache();
  timing.sleep = async () => {};
  server = createFakeServer();
  registerReservationTools(server);
});

/** Routes for one reservation; `extra` routes go first so they win. */
function routes({ res = reservation(), extra = [] } = {}) {
  return [
    ...extra,
    { path: "/api/v1.3/getHotels", reply: () => hotels() },
    {
      path: "/api/v1.3/getReservation",
      reply: ({ query }) =>
        query.get("reservationID") === res.reservationID
          ? { success: true, data: res }
          : { success: false, message: "Reservation not found" },
    },
    { path: "/api/v1.3/getReservations", reply: () => ({ success: true, data: [] }) },
    {
      path: POLICY,
      reply: () => ({ policyText: "Free cancellation until 7 days before arrival." }),
    },
  ];
}

const writes = (calls) => calls.filter((c) => c.method !== "GET");
const asGuest = { confirmation_number: "3UHQ0M3QXW", last_name: "Souza" };

describe("cloudbeds_find_reservation", () => {
  it("opens the reservation with confirmation number and last name", async () => {
    mockFetch(routes());
    const res = await server.call("cloudbeds_find_reservation", asGuest, NOBODY);
    expect(res.isError).toBe(false);
    expect(res.data.reservation).toEqual({
      confirmationNumber: "3UHQ0M3QXW",
      bookedVia: "Website / Booking engine",
      status: "confirmed",
      guestName: "Ana Souza",
      checkIn: D.R_IN,
      checkOut: D.R_OUT,
      nights: 3,
      adults: 2,
      rooms: [
        {
          roomType: "Suite Vista Mar",
          roomNumber: "101",
          checkIn: D.R_IN,
          checkOut: D.R_OUT,
          adults: 2,
          children: 0,
        },
      ],
      total: "1350.00 BRL",
      paid: "450.00 BRL",
      balanceDue: "900.00 BRL",
      canChangeOrCancel: true,
    });
    expect(res.data.cancellationPolicy).toBe("Free cancellation until 7 days before arrival.");
    expect(res.data.summary).toBe(
      `Reservation 3UHQ0M3QXW is confirmed, ${D.R_IN} to ${D.R_OUT} (3 nights), Suite Vista ` +
        "Mar, total 1350.00 BRL, balance due 900.00 BRL.",
    );
  });

  it("never returns cards, documents, addresses or other guests' contacts", async () => {
    mockFetch(routes());
    const res = await server.call("cloudbeds_find_reservation", asGuest, NOBODY);
    for (const secret of ["4242", "123456789", "Rua Secreta", "bruno@", "99999", "visa"]) {
      expect(res.text).not.toContain(secret);
    }
  });

  it("accepts the full name, accents and case, or the booking email", async () => {
    mockFetch(routes({ res: reservation({ guestList: { 1: { guestLastName: "Souzá" } } }) }));
    expect(
      (
        await server.call(
          "cloudbeds_find_reservation",
          { ...asGuest, last_name: "ana SOUZA" },
          NOBODY,
        )
      ).isError,
    ).toBe(false);
    mockFetch(routes());
    const byEmail = await server.call(
      "cloudbeds_find_reservation",
      { confirmation_number: "#3uhq-0m3qxw ", email: " Ana@Example.test" },
      NOBODY,
    );
    expect(byEmail.isError).toBe(false);
  });

  it("answers a wrong name exactly like a wrong number", async () => {
    mockFetch(routes());
    const wrongName = await server.call(
      "cloudbeds_find_reservation",
      { ...asGuest, last_name: "Pereira" },
      NOBODY,
    );
    const wrongNumber = await server.call(
      "cloudbeds_find_reservation",
      { confirmation_number: "ZZZZ", last_name: "Pereira" },
      NOBODY,
    );
    expect(JSON.parse(wrongName.text)).toMatchObject({ code: "NOT_FOUND" });
    expect(wrongName.text.replace("3UHQ0M3QXW", "ZZZZ")).toBe(wrongNumber.text);
    expect(wrongName.text).not.toMatch(/Souza|Ana/);
  });

  it("asks for a last name before looking anything up", async () => {
    const { calls } = mockFetch(routes());
    const res = await server.call(
      "cloudbeds_find_reservation",
      { confirmation_number: "3UHQ0M3QXW" },
      NOBODY,
    );
    expect(JSON.parse(res.text)).toMatchObject({ code: "PRECONDITION" });
    expect(res.text).toMatch(/last name/);
    expect(calls.map((c) => c.path)).toEqual(["/api/v1.3/getHotels"]);
  });

  it("lets a verified customer open their own booking by number alone", async () => {
    mockFetch(routes());
    const own = await server.call(
      "cloudbeds_find_reservation",
      { confirmation_number: "3UHQ0M3QXW" },
      verified({ email: "ana@example.test" }),
    );
    expect(own.isError).toBe(false);
    const other = await server.call(
      "cloudbeds_find_reservation",
      { confirmation_number: "3UHQ0M3QXW" },
      verified({ email: "eve@example.test" }),
    );
    expect(JSON.parse(other.text)).toMatchObject({ code: "PRECONDITION" });
  });

  it("finds an OTA booking by its channel number", async () => {
    const ota = reservation({ thirdPartyIdentifier: "4411223344", source: "Booking.com" });
    const { calls } = mockFetch(
      routes({
        res: ota,
        extra: [
          {
            path: "/api/v1.3/getReservations",
            reply: () => ({
              success: true,
              data: [
                { reservationID: "3UHQ0M3QXW", thirdPartyIdentifier: "4411223344" },
                { reservationID: "OTHER", thirdPartyIdentifier: "44112233440" },
              ],
            }),
          },
        ],
      }),
    );
    const res = await server.call(
      "cloudbeds_find_reservation",
      { confirmation_number: "4411 2233 44", last_name: "Souza", include_policy: false },
      NOBODY,
    );
    expect(res.isError).toBe(false);
    expect(res.data.reservation).toMatchObject({
      otaReference: "4411223344",
      bookedVia: "Booking.com",
      canChangeOrCancel: false,
    });
    expect(res.data.next).toMatch(/booked through Booking\.com/);
    expect(
      calls.find((c) => c.path === "/api/v1.3/getReservations").query.get("sourceReservationId"),
    ).toBe("4411223344");
    expect(calls.some((c) => c.path === POLICY)).toBe(false);
  });

  it("still answers when the policy text cannot be read", async () => {
    mockFetch(routes({ extra: [{ path: POLICY, reply: () => ({ status: 403, body: {} }) }] }));
    const res = await server.call("cloudbeds_find_reservation", asGuest, NOBODY);
    expect(res.isError).toBe(false);
    expect(res.data.cancellationPolicy).toBeUndefined();
  });

  it("lets staff open any reservation by number", async () => {
    mockFetch(routes());
    const res = await server.call(
      "cloudbeds_find_reservation",
      { confirmation_number: "3UHQ0M3QXW" },
      STAFF,
    );
    expect(res.isError).toBe(false);
  });

  it("reports a disconnected app", async () => {
    mockFetch([
      {
        path: "/api/v1.3/getHotels",
        reply: () => ({ status: 401, body: { error: "access_denied" } }),
      },
      { path: "/api/v1.3/getReservation", reply: () => ({ status: 401, body: {} }) },
    ]);
    const res = await server.call("cloudbeds_find_reservation", asGuest, NOBODY);
    expect(JSON.parse(res.text)).toMatchObject({ code: "AUTH_FAILED" });
  });
});

describe("cloudbeds_add_reservation_request", () => {
  it("sets the arrival time, then adds the request as a note", async () => {
    const { calls } = mockFetch(
      routes({
        extra: [
          { method: "PUT", path: "/api/v1.3/putReservation", reply: () => ({ success: true }) },
          {
            method: "POST",
            path: "/api/v1.3/postReservationNote",
            reply: () => ({ success: true, reservationNoteID: "n1" }),
          },
        ],
      }),
    );
    const res = await server.call(
      "cloudbeds_add_reservation_request",
      { ...asGuest, request: "Cot needed, arriving late", arrival_time: "11:30pm" },
      NOBODY,
    );
    expect(res.isError).toBe(false);
    const [put, post] = writes(calls);
    expect(put.body).toEqual({
      propertyID: "200001",
      reservationID: "3UHQ0M3QXW",
      estimatedArrivalTime: "23:30:00",
    });
    expect(post.body.reservationNote).toBe(
      "Guest request via chat: Cot needed, arriving late\nEstimated arrival: 23:30",
    );
    expect(res.data).toMatchObject({ noteId: "n1", estimatedArrivalTime: "23:30" });
    expect(res.data.summary).toMatch(/hotel will confirm/);
  });

  it("writes nothing for someone who cannot prove the booking", async () => {
    const { calls } = mockFetch(routes());
    const res = await server.call(
      "cloudbeds_add_reservation_request",
      { ...asGuest, last_name: "Pereira", request: "Late checkout" },
      NOBODY,
    );
    expect(JSON.parse(res.text)).toMatchObject({ code: "NOT_FOUND" });
    expect(writes(calls)).toHaveLength(0);
  });

  it("refuses a cancelled reservation and a bad time", async () => {
    const { calls } = mockFetch(routes({ res: reservation({ status: "canceled" }) }));
    const cancelled = await server.call(
      "cloudbeds_add_reservation_request",
      { ...asGuest, request: "Late checkout" },
      NOBODY,
    );
    expect(JSON.parse(cancelled.text)).toMatchObject({ code: "PRECONDITION" });
    const badTime = await server.call(
      "cloudbeds_add_reservation_request",
      { ...asGuest, request: "x", arrival_time: "soonish" },
      NOBODY,
    );
    expect(badTime.text).toMatch(/not a time of day/);
    expect(writes(calls)).toHaveLength(0);
  });

  it("parses the arrival times guests write", () => {
    expect(cleanArrivalTime("22:30")).toBe("22:30:00");
    expect(cleanArrivalTime("9h")).toBe("09:00:00");
    expect(cleanArrivalTime("12am")).toBe("00:00:00");
    expect(cleanArrivalTime("7 pm")).toBe("19:00:00");
    expect(() => cleanArrivalTime("25:00")).toThrow(/not a time/);
    expect(() => cleanArrivalTime("13pm")).toThrow(/not a time/);
  });
});

describe("cloudbeds_change_reservation_dates", () => {
  const NEW_IN = addDays(D.today, 90);
  const NEW_OUT = addDays(D.today, 92);

  function changeRoutes({ res = reservation(), put, rates = () => rateDetails() } = {}) {
    return routes({
      res,
      extra: [
        { path: "/api/v1.3/getReservationsWithRateDetails", reply: rates },
        {
          method: "PUT",
          path: "/api/v1.3/putReservation",
          reply:
            put ||
            (() => ({
              success: true,
              data: reservation({
                startDate: NEW_IN,
                endDate: NEW_OUT,
                total: 900,
                balance: 450,
              }),
            })),
        },
      ],
    });
  }

  it("moves every room to the new dates on its own rate, as a guest change", async () => {
    const { calls } = mockFetch(changeRoutes());
    const res = await server.call(
      "cloudbeds_change_reservation_dates",
      { ...asGuest, check_in: NEW_IN, nights: 2 },
      NOBODY,
    );
    expect(res.isError).toBe(false);
    const [put] = writes(calls);
    expect(put.body).toEqual({
      propertyID: "200001",
      reservationID: "3UHQ0M3QXW",
      modifiedByGuest: "true",
      "rooms[0][subReservationID]": "3UHQ0M3QXW",
      "rooms[0][roomTypeID]": "11",
      "rooms[0][checkinDate]": NEW_IN,
      "rooms[0][checkoutDate]": NEW_OUT,
      "rooms[0][adults]": "2",
      "rooms[0][children]": "0",
      "rooms[0][rateID]": "77",
    });
    expect(res.data.previous).toEqual({ checkIn: D.R_IN, checkOut: D.R_OUT, total: "1350.00 BRL" });
    expect(res.data.summary).toBe(
      `Reservation 3UHQ0M3QXW now runs ${NEW_IN} to ${NEW_OUT} (2 nights); new total ` +
        "900.00 BRL (was 1350.00 BRL), balance due 450.00 BRL.",
    );
  });

  it("refuses OTA bookings, stays already started, and split stays without writing", async () => {
    const cases = [
      { res: reservation({ thirdPartyIdentifier: "4411", source: "Expedia" }), msg: /Expedia/ },
      { res: reservation({ status: "checked_in" }), msg: /checked in/ },
      {
        res: reservation(),
        rates: () =>
          rateDetails({
            rooms: [
              { ...rateDetails().data[0].rooms[0], roomCheckOut: D.R_IN },
              { ...rateDetails().data[0].rooms[0], roomTypeID: "12", roomCheckIn: D.R_IN },
            ],
          }),
        msg: /split stay/,
      },
    ];
    for (const c of cases) {
      const { calls } = mockFetch(changeRoutes(c));
      const res = await server.call(
        "cloudbeds_change_reservation_dates",
        { ...asGuest, check_in: NEW_IN, check_out: NEW_OUT },
        NOBODY,
      );
      expect(JSON.parse(res.text)).toMatchObject({ code: "PRECONDITION" });
      expect(res.text).toMatch(c.msg);
      expect(writes(calls)).toHaveLength(0);
    }
  });

  it("passes on Cloudbeds' refusal (no availability, past the change deadline)", async () => {
    mockFetch(
      changeRoutes({
        put: () => ({ success: false, message: "Changes are not allowed after the deadline" }),
      }),
    );
    const res = await server.call(
      "cloudbeds_change_reservation_dates",
      { ...asGuest, check_in: NEW_IN, check_out: NEW_OUT },
      NOBODY,
    );
    expect(JSON.parse(res.text)).toMatchObject({ code: "PROVIDER_REFUSED" });
    expect(res.text).toMatch(/after the deadline\. Nothing was changed/);
  });

  it("says the outcome is unknown when the write fails mid-way", async () => {
    const { calls } = mockFetch(changeRoutes({ put: () => ({ status: 503, body: {} }) }));
    const res = await server.call(
      "cloudbeds_change_reservation_dates",
      { ...asGuest, check_in: NEW_IN, check_out: NEW_OUT },
      NOBODY,
    );
    expect(JSON.parse(res.text)).toMatchObject({ code: "OUTCOME_UNKNOWN" });
    expect(writes(calls)).toHaveLength(1);
  });

  it("refuses the dates the reservation already has", async () => {
    mockFetch(changeRoutes());
    const res = await server.call(
      "cloudbeds_change_reservation_dates",
      { ...asGuest, check_in: D.R_IN, check_out: D.R_OUT },
      NOBODY,
    );
    expect(JSON.parse(res.text)).toMatchObject({ code: "BAD_INPUT" });
  });
});

describe("cloudbeds_cancel_reservation", () => {
  function cancelRoutes(res = reservation(), noteReply = () => ({ success: true })) {
    return routes({
      res,
      extra: [
        { method: "PUT", path: "/api/v1.3/putReservation", reply: () => ({ success: true }) },
        { method: "POST", path: "/api/v1.3/postReservationNote", reply: noteReply },
      ],
    });
  }

  it("cancels as the guest, emails them, and records the reason", async () => {
    const { calls } = mockFetch(cancelRoutes());
    const res = await server.call(
      "cloudbeds_cancel_reservation",
      { ...asGuest, reason: "Flight cancelled" },
      NOBODY,
    );
    expect(res.isError).toBe(false);
    const [put, note] = writes(calls);
    expect(put.body).toEqual({
      propertyID: "200001",
      reservationID: "3UHQ0M3QXW",
      status: "canceled",
      canceledByGuest: "true",
      sendStatusChangeEmail: "true",
    });
    expect(note.body.reservationNote).toBe(
      "Cancelled by the guest via chat. Reason: Flight cancelled",
    );
    expect(res.data).toMatchObject({
      status: "cancelled",
      reasonNoteSaved: true,
      cancellationPolicy: "Free cancellation until 7 days before arrival.",
    });
    expect(res.data.next).toMatch(/do not promise a refund/);
  });

  it("keeps the cancellation when only the reason note fails", async () => {
    mockFetch(cancelRoutes(reservation(), () => ({ status: 500, body: {} })));
    const res = await server.call(
      "cloudbeds_cancel_reservation",
      { ...asGuest, reason: "Changed plans" },
      NOBODY,
    );
    expect(res.isError).toBe(false);
    expect(res.data.reasonNoteSaved).toBe(false);
  });

  it("refuses already-cancelled and OTA reservations without writing", async () => {
    for (const res of [
      reservation({ status: "canceled" }),
      reservation({ thirdPartyIdentifier: "99", source: "Booking.com" }),
    ]) {
      const { calls } = mockFetch(cancelRoutes(res));
      const out = await server.call("cloudbeds_cancel_reservation", asGuest, NOBODY);
      expect(JSON.parse(out.text)).toMatchObject({ code: "PRECONDITION" });
      expect(writes(calls)).toHaveLength(0);
    }
  });

  it("cancels nothing for a guest whose name does not match", async () => {
    const { calls } = mockFetch(cancelRoutes());
    const out = await server.call(
      "cloudbeds_cancel_reservation",
      { ...asGuest, last_name: "Lima Neto" },
      NOBODY,
    );
    expect(JSON.parse(out.text)).toMatchObject({ code: "NOT_FOUND" });
    expect(writes(calls)).toHaveLength(0);
  });
});
