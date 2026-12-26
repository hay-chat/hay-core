/**
 * Booking flows: re-check before write, tags, ownership, and "the write is not
 * called when a check fails". Now is Mon 7 Dec 2026 09:00 UTC; Lisbon business
 * open Mon-Fri 09:00-12:00, 30-minute slots, 2 h notice.
 */
import { createRequire } from "node:module";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

const require = createRequire(import.meta.url);
const {
  createFakeServer,
  mockFetch,
  googleError,
  asVerified,
  AS_ANA,
  AS_STAFF,
  ANONYMOUS,
} = require("./harness");
const { CAL, BASE, calendarEntry, freeBusyReply, ourEvent, setSettings } = require("./fixtures");
const { registerBookingTools } = require("../tools/bookings");
const { timing } = require("../lib/client");
const { resetBookingCaps, MAX_PER_EMAIL, MAX_PER_PROCESS } = require("../lib/booking-cap");

let server;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-07T09:00:00Z"));
  timing.baseMs = 0;
  resetBookingCaps();
  setSettings();
  server = createFakeServer();
  registerBookingTools(server);
});
afterEach(() => vi.useRealTimers());

const EVENTS = `${BASE}/calendars/${CAL}/events`;
const calendarRoute = {
  path: `${BASE}/users/me/calendarList/${CAL}`,
  reply: () => calendarEntry(),
};
const freeRoute = (busy = []) => ({
  method: "POST",
  path: `${BASE}/freeBusy`,
  reply: freeBusyReply({ [CAL]: busy }),
});
const insertRoute = (extra = {}) => ({
  method: "POST",
  path: EVENTS,
  reply: (ctx) => ({ id: "newevt123", status: "confirmed", ...ctx.body, ...extra }),
});
const writes = (calls) => calls.filter((c) => c.method !== "GET" && !c.path.endsWith("/freeBusy"));

describe("create_booking", () => {
  const args = {
    start: "2026-12-10T10:00:00Z",
    attendeeName: "Ana Silva",
    attendeeEmail: " Ana@Example.com ",
  };

  it("re-checks free/busy, then books with the customer invited and tagged", async () => {
    const calls = mockFetch([calendarRoute, freeRoute(), insertRoute()]);
    const { isError, data } = await server.call(
      "create_booking",
      { ...args, notes: "Knee pain", attendeePhoneNumber: "+351 912 345 678" },
      ANONYMOUS,
    );
    expect(isError).toBe(false);

    const order = calls.map((c) => `${c.method} ${c.path.replace(BASE, "")}`);
    expect(order).toEqual([
      `GET /users/me/calendarList/${CAL}`,
      "POST /freeBusy",
      `POST /calendars/${CAL}/events`,
    ]);
    const insert = calls[2];
    expect(insert.query.get("sendUpdates")).toBe("all");
    expect(insert.query.has("conferenceDataVersion")).toBe(false);
    expect(insert.body).toMatchObject({
      summary: "Appointment with Ana Silva",
      start: { dateTime: "2026-12-10T10:00:00.000Z", timeZone: "Europe/Lisbon" },
      end: { dateTime: "2026-12-10T10:30:00.000Z", timeZone: "Europe/Lisbon" },
      attendees: [{ email: "ana@example.com", displayName: "Ana Silva" }],
      extendedProperties: {
        private: {
          hayBooking: "1",
          hayAttendeeEmail: "ana@example.com",
          hayAttendeePhone: "351912345678",
          hayAttendeePhoneKey: "12345678",
        },
      },
    });
    expect(insert.body.description).toContain("Knee pain");
    expect(insert.body.conferenceData).toBeUndefined();
    expect(data.booking.bookingUid).toBe("newevt123");
    expect(data.summary).toBe(
      "Booked appointment for Ana Silva on Thu, 10 Dec 2026, 10:00–10:30 (Europe/Lisbon). Google emailed the invitation to ana@example.com.",
    );
  });

  it("asks Google for a Meet link when the business turned it on", async () => {
    setSettings({ GOOGLE_CALENDAR_ADD_MEET: "true" });
    const calls = mockFetch([
      calendarRoute,
      freeRoute(),
      insertRoute({ conferenceData: { createRequest: { status: { statusCode: "pending" } } } }),
    ]);
    const { data } = await server.call("create_booking", args);
    const insert = calls.find((c) => c.method === "POST" && c.path === EVENTS);
    expect(insert.query.get("conferenceDataVersion")).toBe("1");
    expect(insert.body.conferenceData.createRequest.conferenceSolutionKey).toEqual({
      type: "hangoutsMeet",
    });
    expect(insert.body.conferenceData.createRequest.requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(data.summary).toMatch(/Meet link is in the invitation/);
  });

  it("relays the Meet link when Google returns it straight away", async () => {
    setSettings({ GOOGLE_CALENDAR_ADD_MEET: "true" });
    mockFetch([
      calendarRoute,
      freeRoute(),
      insertRoute({ hangoutLink: "https://meet.google.com/abc-defg-hij" }),
    ]);
    const { data } = await server.call("create_booking", args);
    expect(data.booking.meetLink).toBe("https://meet.google.com/abc-defg-hij");
    expect(data.summary).toContain("https://meet.google.com/abc-defg-hij");
  });

  it("books nothing when the slot was taken meanwhile, and offers what is free", async () => {
    const calls = mockFetch([
      calendarRoute,
      freeRoute([{ start: "2026-12-10T09:45:00Z", end: "2026-12-10T10:15:00Z" }]),
      insertRoute(),
    ]);
    const { isError, data } = await server.call("create_booking", args);
    expect(isError).toBe(true);
    expect(data.code).toBe("PRECONDITION");
    expect(data.message).toMatch(/Free that day: 09:00, 10:30, 11:00, 11:30/);
    expect(writes(calls)).toHaveLength(0);
  });

  it.each([
    ["outside working hours", "2026-12-10T15:00:00Z"],
    ["on a weekend", "2026-12-12T10:00:00Z"],
    ["inside the minimum notice", "2026-12-07T10:00:00Z"],
    ["off the slot grid", "2026-12-10T10:10:00Z"],
    ["past the booking window", "2027-02-01T10:00:00Z"],
  ])("refuses a time %s without writing", async (_label, start) => {
    const calls = mockFetch([calendarRoute, freeRoute(), insertRoute()]);
    const { data } = await server.call("create_booking", { ...args, start });
    expect(data.code).toBe("PRECONDITION");
    expect(writes(calls)).toHaveLength(0);
  });

  it("reads a local time without offset in the business's zone", async () => {
    const calls = mockFetch([calendarRoute, freeRoute(), insertRoute()]);
    await server.call("create_booking", { ...args, start: "2026-12-10 11:30" });
    expect(calls.find((c) => c.method === "POST" && c.path === EVENTS).body.start.dateTime).toBe(
      "2026-12-10T11:30:00.000Z",
    );
  });

  it("uses the verified customer's email when none is given", async () => {
    const calls = mockFetch([calendarRoute, freeRoute(), insertRoute()]);
    await server.call("create_booking", { start: args.start, attendeeName: "Ana Silva" }, AS_ANA);
    expect(calls.find((c) => c.path === EVENTS).body.attendees[0].email).toBe("ana@example.com");
  });

  it("asks for an email when there is none, and for a valid one", async () => {
    let calls = mockFetch([calendarRoute, freeRoute(), insertRoute()]);
    let res = await server.call(
      "create_booking",
      { start: args.start, attendeeName: "Ana" },
      ANONYMOUS,
    );
    expect(res.data.code).toBe("BAD_INPUT");
    expect(res.data.details.field).toBe("attendeeEmail");
    res = await server.call(
      "create_booking",
      { ...args, attendeeEmail: "ana at example" },
      ANONYMOUS,
    );
    expect(res.data.code).toBe("BAD_INPUT");
    expect(calls).toHaveLength(0);
  });

  // Regression: create_booking runs without approval for anyone in the chat, so one
  // conversation could fill the calendar and flood an inbox with invitations.
  it(`stops after ${MAX_PER_EMAIL} bookings for one email in an hour`, async () => {
    const calls = mockFetch([calendarRoute, freeRoute(), insertRoute()]);
    for (let i = 0; i < MAX_PER_EMAIL; i += 1) {
      expect((await server.call("create_booking", args, ANONYMOUS)).isError).toBe(false);
    }
    const res = await server.call("create_booking", args, ANONYMOUS);
    expect(res.data).toMatchObject({ code: "PRECONDITION", details: { reason: "BOOKING_LIMIT" } });
    expect(calls.filter((c) => c.method === "POST" && c.path === EVENTS)).toHaveLength(MAX_PER_EMAIL);
    // An hour later the email may book again.
    vi.setSystemTime(new Date("2026-12-07T10:01:00Z"));
    expect((await server.call("create_booking", args, ANONYMOUS)).isError).toBe(false);
  });

  it(`stops unverified callers after ${MAX_PER_PROCESS} bookings an hour, whatever the email`, async () => {
    mockFetch([calendarRoute, freeRoute(), insertRoute()]);
    for (let i = 0; i < MAX_PER_PROCESS; i += 1) {
      const res = await server.call("create_booking", { ...args, attendeeEmail: `u${i}@example.com` }, ANONYMOUS);
      expect(res.isError).toBe(false);
    }
    const res = await server.call("create_booking", { ...args, attendeeEmail: "fresh@example.com" }, ANONYMOUS);
    expect(res.data.details.reason).toBe("BOOKING_LIMIT");
    // A verified customer and the team are not held by the unverified ceiling.
    expect((await server.call("create_booking", { ...args, attendeeEmail: undefined }, AS_ANA)).isError).toBe(false);
    expect((await server.call("create_booking", args, AS_STAFF)).isError).toBe(false);
  });

  it("refuses a link, a line break or a very long name from anyone but the team", async () => {
    const calls = mockFetch([calendarRoute, freeRoute(), insertRoute()]);
    for (const attendeeName of ["Ana http://x.example", "Ana www.x.example", "Ana\nSilva", "a".repeat(81)]) {
      const res = await server.call("create_booking", { ...args, attendeeName }, ANONYMOUS);
      expect(res.data).toMatchObject({ code: "BAD_INPUT", details: { field: "attendeeName" } });
    }
    expect(writes(calls)).toEqual([]);
  });

  it("removes links from notes unless the invite goes to the caller's own verified email", async () => {
    const calls = mockFetch([calendarRoute, freeRoute(), insertRoute()]);
    const notes = "see https://x.example now";
    const description = async (extra) => {
      await server.call("create_booking", { ...args, notes }, extra);
      return calls.filter((c) => c.method === "POST" && c.path === EVENTS).at(-1).body.description;
    };
    const anonymous = await description(ANONYMOUS);
    expect(anonymous).toContain("see [link removed] now");
    expect(anonymous).not.toContain("x.example");
    expect(await description(AS_ANA)).toContain(notes);
  });

  it("cuts long notes", async () => {
    const calls = mockFetch([calendarRoute, freeRoute(), insertRoute()]);
    await server.call("create_booking", { ...args, notes: "n".repeat(600) }, ANONYMOUS);
    const { description } = calls.find((c) => c.method === "POST" && c.path === EVENTS).body;
    expect(description).toContain("n".repeat(500));
    expect(description).not.toContain("n".repeat(501));
  });

  it(`holds a verified caller inviting other addresses to ${MAX_PER_PROCESS} an hour`, async () => {
    mockFetch([calendarRoute, freeRoute(), insertRoute()]);
    const book = (attendeeEmail) =>
      server.call("create_booking", { ...args, attendeeEmail }, asVerified("a@x.example"));
    for (let i = 0; i < MAX_PER_PROCESS; i += 1) {
      expect((await book(`u${i}@example.com`)).isError).toBe(false);
    }
    expect((await book("fresh@example.com")).data.details.reason).toBe("BOOKING_LIMIT");
    // Their own address is still bookable.
    expect((await book("a@x.example")).isError).toBe(false);
  });

  it("reports an unconfirmed insert as OUTCOME_UNKNOWN and does not retry it", async () => {
    const calls = mockFetch([
      calendarRoute,
      freeRoute(),
      { method: "POST", path: EVENTS, reply: () => googleError(503, "backendError") },
    ]);
    const { data } = await server.call("create_booking", args);
    expect(data.code).toBe("OUTCOME_UNKNOWN");
    expect(data.message).toMatch(/list_bookings/);
    expect(calls.filter((c) => c.path === EVENTS)).toHaveLength(1);
  });

  it("says the calendar cannot be written when Google refuses", async () => {
    mockFetch([
      calendarRoute,
      freeRoute(),
      { method: "POST", path: EVENTS, reply: () => googleError(403, "requiredAccessLevel") },
    ]);
    const { data } = await server.call("create_booking", args);
    expect(data.code).toBe("SCOPE_MISSING");
  });
});

describe("list_bookings", () => {
  const listRoute = (items) => ({ path: EVENTS, reply: () => ({ items }) });

  it("lists only the verified customer's tagged appointments", async () => {
    const calls = mockFetch([calendarRoute, listRoute([ourEvent()])]);
    const { isError, data } = await server.call("list_bookings", {}, AS_ANA);
    expect(isError).toBe(false);
    expect(data.bookings).toEqual([
      {
        bookingUid: "evt12345",
        calendar: "Studio",
        status: "upcoming",
        start: "2026-12-10T10:00:00.000Z",
        end: "2026-12-10T10:30:00.000Z",
        when: "Thu, 10 Dec 2026, 10:00–10:30 (Europe/Lisbon)",
        attendeeName: "Ana Silva",
        attendeeEmail: "ana@example.com",
        attendeeResponse: "needsAction",
        meetLink: null,
      },
    ]);
    const list = calls.find((c) => c.path === EVENTS);
    expect(list.query.getAll("privateExtendedProperty")).toEqual([
      "hayBooking=1",
      "hayAttendeeEmail=ana@example.com",
    ]);
    expect(list.query.get("timeMin")).toBe("2026-12-07T09:00:00.000Z");
    expect(list.query.get("singleEvents")).toBe("true");
  });

  it("also searches by the verified phone and merges the results", async () => {
    const calls = mockFetch([calendarRoute, listRoute([ourEvent()])]);
    const { data } = await server.call(
      "list_bookings",
      {},
      asVerified("ana@example.com", { phone: "+351 912 345 678" }),
    );
    expect(data.bookings).toHaveLength(1);
    const filters = calls
      .filter((c) => c.path === EVENTS)
      .map((c) => c.query.getAll("privateExtendedProperty")[1]);
    expect(filters.sort()).toEqual([
      "hayAttendeeEmail=ana@example.com",
      "hayAttendeePhoneKey=12345678",
    ]);
  });

  const phoneBooking = (stored) =>
    ourEvent({
      attendees: [],
      extendedProperties: {
        private: { hayBooking: "1", hayAttendeePhone: stored, hayAttendeePhoneKey: "12345678" },
      },
    });
  const byPhone = (phone) => asVerified(null, { phone });

  it.each([
    ["351912345678", "+351 912 345 678"],
    ["351912345678", "912 345 678"],
    ["912345678", "+351 912 345 678"],
  ])("matches a booking tagged %s for the verified phone %s", async (stored, phone) => {
    mockFetch([calendarRoute, listRoute([phoneBooking(stored)])]);
    const { data } = await server.call("list_bookings", {}, byPhone(phone));
    expect(data.bookings).toHaveLength(1);
  });

  it("does not match another number that only shares its last 8 digits", async () => {
    mockFetch([calendarRoute, listRoute([phoneBooking("351912345678")])]);
    const { data } = await server.call("list_bookings", {}, byPhone("+44 7712 345 678"));
    expect(data.bookings).toEqual([]);
  });

  it("refuses that other number the appointment by id too", async () => {
    mockFetch([
      calendarRoute,
      { path: `${EVENTS}/evt12345`, reply: () => phoneBooking("351912345678") },
    ]);
    const { data } = await server.call(
      "get_booking",
      { bookingUid: "evt12345" },
      byPhone("+44 7712 345 678"),
    );
    expect(data.code).toBe("PRECONDITION");
  });

  it("drops events without this plugin's tag even if Google returned them", async () => {
    mockFetch([calendarRoute, listRoute([ourEvent({ id: "other999", extendedProperties: {} })])]);
    const { data } = await server.call("list_bookings", {}, AS_ANA);
    expect(data.bookings).toEqual([]);
    expect(data.summary).toMatch(/No upcoming appointments/);
  });

  it("refuses an unverified customer without calling Google", async () => {
    const calls = mockFetch([calendarRoute, listRoute([ourEvent()])]);
    const { data } = await server.call(
      "list_bookings",
      { attendeeEmail: "ana@example.com" },
      ANONYMOUS,
    );
    expect(data.code).toBe("PRECONDITION");
    expect(calls).toHaveLength(0);
  });

  it("refuses a verified customer asking for someone else's email", async () => {
    const calls = mockFetch([calendarRoute, listRoute([ourEvent()])]);
    const { data } = await server.call(
      "list_bookings",
      { attendeeEmail: "rui@example.com" },
      AS_ANA,
    );
    expect(data.code).toBe("PRECONDITION");
    expect(calls).toHaveLength(0);
  });

  it("lets the team look up any email, and asks staff for one", async () => {
    const calls = mockFetch([calendarRoute, listRoute([])]);
    let res = await server.call("list_bookings", {}, AS_STAFF);
    expect(res.data.code).toBe("BAD_INPUT");
    res = await server.call(
      "list_bookings",
      { attendeeEmail: "Rui@Example.com", status: "past" },
      AS_STAFF,
    );
    expect(res.isError).toBe(false);
    const list = calls.find((c) => c.path === EVENTS);
    expect(list.query.getAll("privateExtendedProperty")[1]).toBe(
      "hayAttendeeEmail=rui@example.com",
    );
    expect(list.query.get("timeMax")).toBe("2026-12-07T09:00:00.000Z");
  });
});

describe("get_booking", () => {
  it("returns the customer's own appointment", async () => {
    mockFetch([
      calendarRoute,
      {
        path: `${EVENTS}/evt12345`,
        reply: () => ourEvent({ hangoutLink: "https://meet.google.com/x" }),
      },
    ]);
    const { data } = await server.call("get_booking", { bookingUid: "evt12345" }, AS_ANA);
    expect(data.booking.meetLink).toBe("https://meet.google.com/x");
  });

  it("answers NOT_FOUND for an event this plugin did not book, without its details", async () => {
    mockFetch([
      calendarRoute,
      {
        path: `${EVENTS}/private01`,
        reply: () =>
          ourEvent({ id: "private01", summary: "Divorce lawyer", extendedProperties: {} }),
      },
    ]);
    const { data } = await server.call("get_booking", { bookingUid: "private01" }, AS_STAFF);
    expect(data.code).toBe("NOT_FOUND");
    expect(JSON.stringify(data)).not.toContain("Divorce");
  });

  it("refuses another customer's appointment", async () => {
    mockFetch([calendarRoute, { path: `${EVENTS}/evt12345`, reply: () => ourEvent() }]);
    const { data } = await server.call(
      "get_booking",
      { bookingUid: "evt12345" },
      asVerified("rui@example.com"),
    );
    expect(data.code).toBe("PRECONDITION");
    expect(JSON.stringify(data)).not.toContain("ana@example.com");
  });

  it("refuses an id that cannot be an event id", async () => {
    mockFetch([calendarRoute]);
    const { data } = await server.call("get_booking", { bookingUid: "../../x" }, AS_ANA);
    expect(data.code).toBe("BAD_INPUT");
  });
});

describe("reschedule_booking", () => {
  const getRoute = (ev = ourEvent()) => ({ path: `${EVENTS}/evt12345`, reply: () => ev });
  // Busy time from the calendar's own events: the appointment itself plus a 09:00 event.
  const windowRoute = {
    path: EVENTS,
    reply: (ctx) => {
      expect(ctx.query.get("fields")).toMatch(/^items\(id,status,transparency,start,end/);
      return {
        items: [
          {
            id: "evt12345",
            start: { dateTime: "2026-12-10T10:00:00Z" },
            end: { dateTime: "2026-12-10T10:30:00Z" },
          },
          {
            id: "busy1",
            start: { dateTime: "2026-12-10T09:00:00Z" },
            end: { dateTime: "2026-12-10T09:30:00Z" },
          },
          {
            id: "free1",
            transparency: "transparent",
            start: { dateTime: "2026-12-10T11:00:00Z" },
            end: { dateTime: "2026-12-10T12:00:00Z" },
          },
        ],
      };
    },
  };
  const patchRoute = {
    method: "PATCH",
    path: `${EVENTS}/evt12345`,
    reply: (ctx) => ({ ...ourEvent(), ...ctx.body }),
  };

  it("moves the appointment into time overlapping its own old slot", async () => {
    const calls = mockFetch([calendarRoute, getRoute(), windowRoute, patchRoute]);
    const { isError, data } = await server.call(
      "reschedule_booking",
      { bookingUid: "evt12345", start: "2026-12-10T10:30:00Z", reschedulingReason: "Traffic" },
      AS_ANA,
    );
    expect(isError).toBe(false);
    const patch = calls.find((c) => c.method === "PATCH");
    expect(patch.query.get("sendUpdates")).toBe("all");
    expect(patch.body.start.dateTime).toBe("2026-12-10T10:30:00.000Z");
    expect(patch.body.end.dateTime).toBe("2026-12-10T11:00:00.000Z");
    expect(patch.body.description).toMatch(/Rescheduled: Traffic$/);
    expect(data.summary).toBe(
      "Moved the appointment from Thu, 10 Dec 2026, 10:00–10:30 (Europe/Lisbon) to Thu, 10 Dec 2026, 10:30–11:00 (Europe/Lisbon). Google emailed the customer the new time.",
    );
  });

  it("refuses a new time taken by another event and does not patch", async () => {
    const calls = mockFetch([calendarRoute, getRoute(), windowRoute, patchRoute]);
    const { data } = await server.call(
      "reschedule_booking",
      { bookingUid: "evt12345", start: "2026-12-10T09:00:00Z" },
      AS_ANA,
    );
    expect(data.code).toBe("PRECONDITION");
    expect(data.details.free.map((f) => f.local)).toEqual([
      "09:30",
      "10:00",
      "10:30",
      "11:00",
      "11:30",
    ]);
    expect(writes(calls)).toHaveLength(0);
  });

  it("finds the verified customer's only upcoming appointment when no id is given", async () => {
    const calls = mockFetch([
      calendarRoute,
      {
        path: EVENTS,
        reply: (ctx) =>
          ctx.query.get("privateExtendedProperty")
            ? { items: [ourEvent()] }
            : windowRoute.reply(ctx),
      },
      patchRoute,
    ]);
    const { isError } = await server.call(
      "reschedule_booking",
      { start: "2026-12-11T09:00:00Z" },
      AS_ANA,
    );
    expect(isError).toBe(false);
    expect(calls.filter((c) => c.method === "PATCH")).toHaveLength(1);
  });

  it("asks which one when the customer has several", async () => {
    const calls = mockFetch([
      calendarRoute,
      {
        path: EVENTS,
        reply: () => ({
          items: [
            ourEvent(),
            ourEvent({
              id: "evt67890",
              start: { dateTime: "2026-12-11T10:00:00Z" },
              end: { dateTime: "2026-12-11T10:30:00Z" },
            }),
          ],
        }),
      },
      patchRoute,
    ]);
    const { data } = await server.call(
      "reschedule_booking",
      { start: "2026-12-11T09:00:00Z" },
      AS_ANA,
    );
    expect(data.code).toBe("BAD_INPUT");
    expect(data.details.matches.map((m) => m.bookingUid)).toEqual(["evt12345", "evt67890"]);
    expect(writes(calls)).toHaveLength(0);
  });

  it("refuses another customer's appointment without patching", async () => {
    const calls = mockFetch([calendarRoute, getRoute(), windowRoute, patchRoute]);
    const { data } = await server.call(
      "reschedule_booking",
      { bookingUid: "evt12345", start: "2026-12-11T09:00:00Z" },
      asVerified("rui@example.com"),
    );
    expect(data.code).toBe("PRECONDITION");
    expect(writes(calls)).toHaveLength(0);
  });

  it("refuses an unverified customer", async () => {
    const calls = mockFetch([calendarRoute, getRoute(), windowRoute, patchRoute]);
    const { data } = await server.call(
      "reschedule_booking",
      { bookingUid: "evt12345", start: "2026-12-11T09:00:00Z" },
      ANONYMOUS,
    );
    expect(data.code).toBe("PRECONDITION");
    expect(writes(calls)).toHaveLength(0);
  });

  it("refuses to move an appointment that already happened", async () => {
    const past = ourEvent({
      start: { dateTime: "2026-12-01T10:00:00Z" },
      end: { dateTime: "2026-12-01T10:30:00Z" },
    });
    const calls = mockFetch([calendarRoute, getRoute(past), windowRoute, patchRoute]);
    const { data } = await server.call(
      "reschedule_booking",
      { bookingUid: "evt12345", start: "2026-12-11T09:00:00Z" },
      AS_ANA,
    );
    expect(data.code).toBe("PRECONDITION");
    expect(data.message).toMatch(/already started or passed/);
    expect(writes(calls)).toHaveLength(0);
  });
});

describe("cancel_booking", () => {
  const deleteRoute = {
    method: "DELETE",
    path: `${EVENTS}/evt12345`,
    reply: () => ({ status: 204, body: null }),
  };

  it("deletes the customer's appointment and has Google notify them", async () => {
    const calls = mockFetch([
      calendarRoute,
      { path: `${EVENTS}/evt12345`, reply: () => ourEvent() },
      deleteRoute,
    ]);
    const { isError, data } = await server.call(
      "cancel_booking",
      { bookingUid: "evt12345" },
      AS_ANA,
    );
    expect(isError).toBe(false);
    const del = calls.find((c) => c.method === "DELETE");
    expect(del.query.get("sendUpdates")).toBe("all");
    expect(data.summary).toBe(
      "Cancelled the appointment on Thu, 10 Dec 2026, 10:00–10:30 (Europe/Lisbon). Google emailed the cancellation to ana@example.com.",
    );
  });

  it("lets the team cancel by id from the playground", async () => {
    const calls = mockFetch([
      calendarRoute,
      { path: `${EVENTS}/evt12345`, reply: () => ourEvent() },
      deleteRoute,
    ]);
    const { isError } = await server.call("cancel_booking", { bookingUid: "evt12345" }, AS_STAFF);
    expect(isError).toBe(false);
    expect(calls.filter((c) => c.method === "DELETE")).toHaveLength(1);
  });

  it("never deletes an event this plugin did not create", async () => {
    const calls = mockFetch([
      calendarRoute,
      {
        path: `${EVENTS}/evt12345`,
        reply: () => ourEvent({ extendedProperties: { private: {} } }),
      },
      deleteRoute,
    ]);
    const { data } = await server.call("cancel_booking", { bookingUid: "evt12345" }, AS_STAFF);
    expect(data.code).toBe("NOT_FOUND");
    expect(writes(calls)).toHaveLength(0);
  });

  it("refuses an unverified customer without deleting", async () => {
    const calls = mockFetch([
      calendarRoute,
      { path: `${EVENTS}/evt12345`, reply: () => ourEvent() },
      deleteRoute,
    ]);
    const { data } = await server.call("cancel_booking", { bookingUid: "evt12345" }, ANONYMOUS);
    expect(data.code).toBe("PRECONDITION");
    expect(data.message).toMatch(/not verified/);
    expect(writes(calls)).toHaveLength(0);
  });

  it("says when the customer has nothing to cancel", async () => {
    mockFetch([calendarRoute, { path: EVENTS, reply: () => ({ items: [] }) }]);
    const { data } = await server.call("cancel_booking", {}, AS_ANA);
    expect(data.code).toBe("NOT_FOUND");
  });

  it("maps an already-deleted event to NOT_FOUND", async () => {
    mockFetch([
      calendarRoute,
      { path: `${EVENTS}/evt12345`, reply: () => ourEvent() },
      { method: "DELETE", path: `${EVENTS}/evt12345`, reply: () => googleError(410, "deleted") },
    ]);
    const { data } = await server.call("cancel_booking", { bookingUid: "evt12345" }, AS_ANA);
    expect(data.code).toBe("NOT_FOUND");
  });
});
