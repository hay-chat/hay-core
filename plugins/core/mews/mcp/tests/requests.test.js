import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { IDS, OP, customer, mewsRoutes } = require("./fixtures");
const { createFakeServer, mockFetch, NOBODY } = require("./harness");
const { registerRequestTools, deadlineUtc } = require("../tools/requests");
const { clearPropertyCache } = require("../lib/property");

function server() {
  const s = createFakeServer();
  registerRequestTools(s);
  return s;
}

const TASK = { method: "POST", path: OP("tasks/add"), reply: () => ({ TaskId: "task-1" }) };
const ADD_CUSTOMER = { method: "POST", path: OP("customers/add"), reply: () => ({ Id: "new-customer" }) };
const ADD_RESERVATION = {
  method: "POST",
  path: OP("reservations/add"),
  reply: () => ({ Reservations: [{ Identifier: "1", Reservation: { Id: "new-res", Number: "5001", State: "Enquired" } }] }),
};

beforeEach(() => {
  clearPropertyCache();
  vi.spyOn(globalThis, "setTimeout").mockImplementation((fn) => {
    fn();
    return 0;
  });
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe("mews_add_staff_note", () => {
  it("adds a task linked to the guest's reservation once the last name matches", async () => {
    const { calls } = mockFetch(mewsRoutes({ extra: [TASK] }));
    const res = await server().call(
      "mews_add_staff_note",
      { message: "Arriving around 23:00, please keep the room.", reservation_number: "4821", last_name: "Souza", due: "2030-01-10T18:00" },
      NOBODY,
    );
    expect(res.isError).toBe(false);
    expect(res.data).toMatchObject({ taskId: "task-1", reservationNumber: "4821" });
    const task = calls.find((c) => c.path === OP("tasks/add"));
    expect(task.body).toMatchObject({
      Name: "Guest request, reservation 4821",
      ServiceOrderId: IDS.reservation,
      DeadlineUtc: "2030-01-10T18:00:00.000Z",
    });
    expect(task.body.Description).toMatch(/Arriving around 23:00/);
  });

  it("adds a general task with the guest's contact when there is no reservation", async () => {
    const { calls } = mockFetch(mewsRoutes({ extra: [TASK] }));
    const res = await server().call(
      "mews_add_staff_note",
      { message: "Wants a quote for a wedding block in June.", guest_name: "Rui", email: "rui@example.com" },
      NOBODY,
    );
    expect(res.isError).toBe(false);
    const task = calls.find((c) => c.path === OP("tasks/add"));
    expect(task.body.ServiceOrderId).toBeUndefined();
    expect(task.body.Description).toMatch(/Guest contact: Rui · rui@example.com/);
    // Regression: a hand-off from an unverified caller says so.
    expect(task.body.Description).toMatch(/Identity not verified/);
    expect(Date.parse(task.body.DeadlineUtc)).toBeGreaterThan(Date.now());
  });

  it("does not add the task when the reservation's name does not match", async () => {
    const { calls } = mockFetch(mewsRoutes({ extra: [TASK] }));
    const res = await server().call(
      "mews_add_staff_note",
      { message: "Change my dates", reservation_number: "4821", last_name: "Smith" },
      NOBODY,
    );
    expect(res.error.details.reason).toBe("NO_MATCH");
    expect(calls.some((c) => c.path === OP("tasks/add"))).toBe(false);
  });

  it("answers NOT_FOUND for an unknown reservation and writes nothing", async () => {
    const { calls } = mockFetch(mewsRoutes({ reservations: [], extra: [TASK] }));
    const res = await server().call("mews_add_staff_note", { message: "Hello there", reservation_number: "1", last_name: "Souza" }, NOBODY);
    expect(res.error.code).toBe("NOT_FOUND");
    expect(calls.some((c) => c.path === OP("tasks/add"))).toBe(false);
  });

  it("reports an unconfirmed write as OUTCOME_UNKNOWN without retrying", async () => {
    let n = 0;
    mockFetch(mewsRoutes({ extra: [{ method: "POST", path: OP("tasks/add"), reply: () => (++n, { status: 502, body: {} }) }] }));
    const res = await server().call("mews_add_staff_note", { message: "Need an invoice" }, NOBODY);
    expect(res.error.code).toBe("OUTCOME_UNKNOWN");
    expect(n).toBe(1);
  });

  it("maps auth failure and throttling", async () => {
    mockFetch([{ method: "POST", path: OP("configuration/get"), reply: () => ({ status: 401, body: {} }) }]);
    expect((await server().call("mews_add_staff_note", { message: "Need an invoice" })).error.code).toBe("AUTH_FAILED");
    clearPropertyCache();
    mockFetch(mewsRoutes({ extra: [{ method: "POST", path: OP("tasks/add"), reply: () => ({ status: 429, body: {} }) }] }));
    expect((await server().call("mews_add_staff_note", { message: "Need an invoice" })).error.code).toBe("RATE_LIMITED");
  });
});

describe("mews_request_booking", () => {
  const REQUEST = {
    arrival: "2030-01-10",
    departure: "2030-01-13",
    adults: 2,
    room_type: "double",
    first_name: "Rui",
    last_name: "Costa",
    email: " rui@example.com ",
    phone: "+351 912 345 678",
    notes: "Late arrival",
  };

  it("re-checks availability, creates the guest profile and files an unconfirmed enquiry", async () => {
    const { calls } = mockFetch(mewsRoutes({ customers: [customer()], extra: [ADD_CUSTOMER, ADD_RESERVATION] }));
    const res = await server().call("mews_request_booking", REQUEST, NOBODY);
    expect(res.isError).toBe(false);
    expect(res.data).toMatchObject({
      requestNumber: "5001",
      state: "Enquired",
      nights: 3,
      roomType: "Double Room",
      rate: "Flexible",
      quotedTotal: "380.00",
      currency: "GBP",
    });
    expect(res.data).not.toHaveProperty("newGuestProfile");
    expect(res.data.next).toMatch(/not a confirmed booking/);

    const added = calls.find((c) => c.path === OP("customers/add"));
    expect(added.body).toMatchObject({ FirstName: "Rui", LastName: "Costa", Email: "rui@example.com", OverwriteExisting: false });
    const booking = calls.find((c) => c.path === OP("reservations/add"));
    expect(booking.body).toMatchObject({
      ServiceId: IDS.service,
      SendConfirmationEmail: false,
      CheckOverbooking: true,
      CheckRateApplicability: true,
    });
    expect(booking.body.Reservations[0]).toMatchObject({
      State: "Enquired",
      StartUtc: "2030-01-10T15:00:00.000Z",
      EndUtc: "2030-01-13T11:00:00.000Z",
      CustomerId: "new-customer",
      RequestedCategoryId: IDS.double,
      RateId: IDS.rateFlex,
      PersonCounts: [{ AgeCategoryId: IDS.adult, Count: 2 }],
    });
    expect(booking.body.Reservations[0].Notes).toMatch(/not confirmed.*Late arrival/);
    // Availability is checked before anything is written.
    const order = calls.map((c) => c.path);
    expect(order.indexOf(OP("services/getAvailability"))).toBeLessThan(order.indexOf(OP("customers/add")));
  });

  it("books under an existing profile when the email and last name match", async () => {
    const { calls } = mockFetch(mewsRoutes({ extra: [ADD_CUSTOMER, ADD_RESERVATION] }));
    const res = await server().call(
      "mews_request_booking",
      { ...REQUEST, last_name: "souza", email: "ana@example.com", children: 0, rate: "non-ref" },
      NOBODY,
    );
    expect(res.isError).toBe(false);
    expect(res.data).toMatchObject({ rate: "Non-refundable", quotedTotal: "310.00" });
    // Regression: the answer must not say the email already had a profile at the hotel.
    expect(res.text).not.toMatch(/profile/i);
    expect(calls.some((c) => c.path === OP("customers/add"))).toBe(false);
    expect(calls.find((c) => c.path === OP("reservations/add")).body.Reservations[0].CustomerId).toBe(IDS.customer);
  });

  it("refuses to attach the request to a profile with the same email but another name", async () => {
    const { calls } = mockFetch(mewsRoutes({ extra: [ADD_CUSTOMER, ADD_RESERVATION] }));
    const res = await server().call("mews_request_booking", { ...REQUEST, email: "ana@example.com" }, NOBODY);
    expect(res.error).toMatchObject({ code: "PRECONDITION", details: { reason: "NEEDS_TEAM" } });
    expect(res.text).not.toMatch(/Souza|profile|exists/i);
    expect(calls.some((c) => c.path === OP("customers/add") || c.path === OP("reservations/add"))).toBe(false);
  });

  it("writes nothing when the room type is not free every night", async () => {
    const { calls } = mockFetch(
      mewsRoutes({ availability: { [IDS.double]: [1, 0, 1], [IDS.suite]: [1, 1, 1] }, extra: [ADD_CUSTOMER, ADD_RESERVATION] }),
    );
    const res = await server().call("mews_request_booking", REQUEST, NOBODY);
    expect(res.error.code).toBe("PRECONDITION");
    expect(res.error.message).toMatch(/mews_check_availability/);
    expect(calls.some((c) => c.path === OP("customers/add") || c.path === OP("reservations/add"))).toBe(false);
  });

  it("writes nothing when the party does not fit the room type", async () => {
    const { calls } = mockFetch(mewsRoutes({ extra: [ADD_CUSTOMER, ADD_RESERVATION] }));
    const res = await server().call("mews_request_booking", { ...REQUEST, adults: 3 }, NOBODY);
    expect(res.error.code).toBe("PRECONDITION");
    expect(calls.some((c) => c.path === OP("reservations/add"))).toBe(false);
  });

  it("refuses a private rate and a bad email", async () => {
    mockFetch(mewsRoutes({ extra: [ADD_CUSTOMER, ADD_RESERVATION] }));
    const rate = await server().call("mews_request_booking", { ...REQUEST, rate: "Corporate" }, NOBODY);
    expect(rate.error.code).toBe("BAD_INPUT");
    const email = await server().call("mews_request_booking", { ...REQUEST, email: "rui at example" }, NOBODY);
    expect(email.error.code).toBe("BAD_INPUT");
  });

  it("surfaces a Mews refusal and never retries the reservation write", async () => {
    let n = 0;
    const { calls } = mockFetch(
      mewsRoutes({
        extra: [
          ADD_CUSTOMER,
          { method: "POST", path: OP("reservations/add"), reply: () => (++n, { status: 403, body: { Message: "Rate is not applicable." } }) },
        ],
      }),
    );
    const res = await server().call("mews_request_booking", REQUEST, NOBODY);
    expect(res.error.code).toBe("PROVIDER_REFUSED");
    expect(res.error.message).toMatch(/Rate is not applicable/);
    expect(n).toBe(1);
    expect(JSON.stringify(res)).not.toContain(process.env.MEWS_ACCESS_TOKEN);
    expect(calls.filter((c) => c.path === OP("reservations/add"))).toHaveLength(1);
  });

  it("maps auth failure", async () => {
    mockFetch([{ method: "POST", path: OP("configuration/get"), reply: () => ({ status: 401, body: {} }) }]);
    const res = await server().call("mews_request_booking", REQUEST, NOBODY);
    expect(res.error.code).toBe("AUTH_FAILED");
  });
});

describe("deadlineUtc", () => {
  it("reads a local date/time in the hotel's zone and never sets a past deadline", () => {
    const now = Date.parse("2030-01-01T10:00:00Z");
    expect(deadlineUtc("2030-07-10T18:00", "Europe/London", now)).toBe("2030-07-10T17:00:00.000Z");
    expect(deadlineUtc("2030-07-10", "Europe/London", now)).toBe("2030-07-10T08:00:00.000Z");
    expect(deadlineUtc(undefined, "Europe/London", now)).toBe("2030-01-01T11:00:00.000Z");
    expect(deadlineUtc("2030-01-01T09:00", "Europe/London", now)).toBe("2030-01-01T10:15:00.000Z");
  });
});
