import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const {
  createFakeServer,
  mockFetch,
  writes,
  AS_STAFF,
  ANONYMOUS,
  asVerified,
} = require("./harness");
const {
  calendlyRoutes,
  scheduledEvent,
  invitee,
  INTRO,
  VISIT,
  ORG_URI,
  USER_URI,
} = require("./fixtures");
const { registerBookingTools } = require("../tools/bookings");
const { resetCaches } = require("../lib/calendly");
const { resetBookingCaps, MAX_PER_EMAIL, MAX_PER_PROCESS } = require("../lib/booking-cap");

process.env.CALENDLY_ACCESS_TOKEN = "test-token";

const BOOK = {
  eventType: "intro",
  start: "2030-06-17T13:00:00Z",
  attendeeName: "Ana Silva",
  answers: { company: "Acme" },
};

let server;
beforeEach(() => {
  resetCaches();
  resetBookingCaps();
  server = createFakeServer();
  registerBookingTools(server);
});

describe("create_booking", () => {
  it("checks the slot, then books with the verified email, location and form answers", async () => {
    const state = {};
    const { calls } = mockFetch(calendlyRoutes(state));
    const res = await server.call("create_booking", { ...BOOK, attendeeTimeZone: "Europe/Lisbon" });
    expect(res.isError).toBe(false);
    expect(res.data.status).toBe("BOOKED");
    expect(res.data.bookingUid).toBe("EV-NEW");
    expect(res.data.summary).toBe(
      "Booked 30 Minute Intro Call for Ana Silva on Mon, 17 Jun 2030, 14:00–14:30 (Europe/Lisbon). " +
        "Calendly is emailing the confirmation and calendar invite to ana@example.com.",
    );
    expect(res.data.rescheduleUrl).toContain("reschedulings");
    expect(state.created).toEqual([
      {
        event_type: INTRO.uri,
        start_time: "2030-06-17T13:00:00Z",
        invitee: { name: "Ana Silva", email: "ana@example.com", timezone: "Europe/Lisbon" },
        location: { kind: "zoom_conference" },
        questions_and_answers: [{ question: "Company name", answer: "Acme", position: 0 }],
      },
    ]);
    // The availability check runs before the single write.
    const order = calls.map((c) => `${c.method} ${c.path}`);
    expect(order.indexOf("GET /event_type_available_times")).toBeLessThan(
      order.indexOf("POST /invitees"),
    );
    expect(writes(calls)).toEqual(["POST /invitees"]);
  });

  it("reads a local start in the attendee's time zone and passes phone and guests", async () => {
    const state = {};
    mockFetch(calendlyRoutes(state));
    const res = await server.call("create_booking", {
      ...BOOK,
      start: "2030-06-17 09:00",
      attendeeTimeZone: "America/New_York",
      attendeeEmail: " Bea@Example.com ",
      attendeePhoneNumber: "+351 912 345 678",
      guests: ["boss@example.com"],
    });
    expect(res.isError).toBe(false);
    expect(state.created[0].start_time).toBe("2030-06-17T13:00:00Z");
    expect(state.created[0].invitee).toEqual({
      name: "Ana Silva",
      email: "bea@example.com",
      timezone: "America/New_York",
      text_reminder_number: "+351 912 345 678",
    });
    expect(state.created[0].event_guests).toEqual(["boss@example.com"]);
  });

  it("refuses a taken time with nearby alternatives and books nothing", async () => {
    const { calls } = mockFetch(calendlyRoutes());
    const res = await server.call("create_booking", { ...BOOK, start: "2030-06-17T12:00:00Z" });
    expect(res.data.code).toBe("PRECONDITION");
    expect(res.data.details.reason).toBe("SLOT_TAKEN");
    expect(res.data.message).toContain("Mon, 17 Jun 2030, 13:00 (Europe/Lisbon) is not open");
    expect(res.data.details.alternatives.map((a) => a.start)).toContain("2030-06-17T13:00:00Z");
    expect(writes(calls)).toEqual([]);
  });

  it("asks for required form answers before booking", async () => {
    const { calls } = mockFetch(calendlyRoutes());
    const res = await server.call("create_booking", { ...BOOK, answers: undefined });
    expect(res.data.code).toBe("BAD_INPUT");
    expect(res.data.message).toContain("Ask the customer: Company name");
    expect(writes(calls)).toEqual([]);
  });

  it("refuses an answer to a question the form does not have", async () => {
    mockFetch(calendlyRoutes());
    const res = await server.call("create_booking", {
      ...BOOK,
      answers: { "Favourite colour": "blue" },
    });
    expect(res.data.code).toBe("BAD_INPUT");
    expect(res.data.message).toContain("Its questions are: Company name; Anything else?");
  });

  it("sends a paid event type to the booking link instead", async () => {
    const { calls } = mockFetch(calendlyRoutes());
    const res = await server.call("create_booking", { ...BOOK, eventType: "consultation" });
    expect(res.data.code).toBe("PRECONDITION");
    expect(res.data.details.reason).toBe("PAID_EVENT_TYPE");
    expect(res.data.message).toContain("create_scheduling_link");
    expect(writes(calls)).toEqual([]);
  });

  describe("locations", () => {
    const VISIT_SLOT = { ...BOOK, eventType: "home visit", answers: undefined };

    it("asks which way to meet when the meeting type offers several", async () => {
      mockFetch(calendlyRoutes());
      const res = await server.call("create_booking", VISIT_SLOT);
      expect(res.data.code).toBe("BAD_INPUT");
      expect(res.data.details.options).toEqual([
        "ask invitee",
        "outbound call",
        "google conference",
      ]);
    });

    it("uses the customer's address for a visit and the phone for a call", async () => {
      const state = {};
      mockFetch(calendlyRoutes(state));
      const visit = await server.call("create_booking", {
        ...VISIT_SLOT,
        location: "customer address",
        locationDetails: "Rua Nova 5, Porto",
      });
      expect(visit.isError).toBe(false);
      expect(state.created[0].location).toEqual({
        kind: "ask_invitee",
        location: "Rua Nova 5, Porto",
      });

      const call = await server.call("create_booking", {
        ...VISIT_SLOT,
        location: "phone",
        attendeePhoneNumber: "+351912345678",
      });
      expect(call.isError).toBe(false);
      expect(state.created[1].location).toEqual({
        kind: "outbound_call",
        location: "+351912345678",
      });

      const meet = await server.call("create_booking", { ...VISIT_SLOT, location: "google meet" });
      expect(state.created[2].location).toEqual({ kind: "google_conference" });
      expect(meet.isError).toBe(false);
    });

    it("asks for the address when the visit has none", async () => {
      mockFetch(calendlyRoutes());
      const res = await server.call("create_booking", { ...VISIT_SLOT, location: "their place" });
      expect(res.data.code).toBe("BAD_INPUT");
      expect(res.data.details.field).toBe("locationDetails");
    });
  });

  // Regression: create_booking runs without approval for anyone in the chat, so one
  // conversation could fill the calendar and flood an inbox with invitations.
  describe("booking caps", () => {
    const anon = { ...BOOK, attendeeEmail: "someone@example.com" };

    it(`stops after ${MAX_PER_EMAIL} bookings for one email in an hour`, async () => {
      const state = {};
      mockFetch(calendlyRoutes(state));
      for (let i = 0; i < MAX_PER_EMAIL; i += 1) {
        expect((await server.call("create_booking", anon, ANONYMOUS)).isError).toBe(false);
      }
      const res = await server.call("create_booking", anon, ANONYMOUS);
      expect(res.data).toMatchObject({ code: "PRECONDITION", details: { reason: "BOOKING_LIMIT" } });
      expect(state.created).toHaveLength(MAX_PER_EMAIL);
    });

    it("counts guests as invited emails too", async () => {
      const state = {};
      mockFetch(calendlyRoutes(state));
      for (let i = 0; i < MAX_PER_EMAIL; i += 1) {
        const res = await server.call(
          "create_booking",
          { ...anon, attendeeEmail: `p${i}@example.com`, guests: ["victim@example.com"] },
          ANONYMOUS,
        );
        expect(res.isError).toBe(false);
      }
      const res = await server.call(
        "create_booking",
        { ...anon, attendeeEmail: "p9@example.com", guests: ["victim@example.com"] },
        ANONYMOUS,
      );
      expect(res.data.details.reason).toBe("BOOKING_LIMIT");
    });

    it(`stops unverified callers after ${MAX_PER_PROCESS} bookings an hour, whatever the email`, async () => {
      const state = {};
      mockFetch(calendlyRoutes(state));
      for (let i = 0; i < MAX_PER_PROCESS; i += 1) {
        const res = await server.call("create_booking", { ...anon, attendeeEmail: `u${i}@example.com` }, ANONYMOUS);
        expect(res.isError).toBe(false);
      }
      const res = await server.call("create_booking", { ...anon, attendeeEmail: "fresh@example.com" }, ANONYMOUS);
      expect(res.data.details.reason).toBe("BOOKING_LIMIT");
      // The team is never capped.
      expect((await server.call("create_booking", anon, AS_STAFF)).isError).toBe(false);
    });
  });

  describe("booking caps for a verified caller", () => {
    const own = asVerified("ana@example.com");
    const fill = async (argsFor) => {
      mockFetch(calendlyRoutes({}));
      for (let i = 0; i < MAX_PER_PROCESS; i += 1) {
        expect((await server.call("create_booking", argsFor(i), own)).isError).toBe(false);
      }
    };

    it("applies the hourly ceiling to invitations for other addresses", async () => {
      await fill((i) => ({ ...BOOK, attendeeEmail: `u${i}@example.com` }));
      const res = await server.call("create_booking", { ...BOOK, attendeeEmail: "fresh@example.com" }, own);
      expect(res.data?.details?.reason).toBe("BOOKING_LIMIT");
      expect((await server.call("create_booking", BOOK, own)).isError).toBe(false);
    });

    it("counts a booking with other guests as inviting other addresses", async () => {
      await fill((i) => ({ ...BOOK, attendeeEmail: `u${i}@example.com` }));
      const res = await server.call("create_booking", { ...BOOK, guests: ["g@example.com"] }, own);
      expect(res.data?.details?.reason).toBe("BOOKING_LIMIT");
    });
  });

  it("needs an email when nobody is verified", async () => {
    mockFetch(calendlyRoutes());
    const res = await server.call("create_booking", BOOK, ANONYMOUS);
    expect(res.data.code).toBe("BAD_INPUT");
    expect(res.data.details.field).toBe("attendeeEmail");
  });

  it("refuses a time in the past or a day without a time", async () => {
    mockFetch(calendlyRoutes());
    const past = await server.call("create_booking", { ...BOOK, start: "2020-01-01T10:00:00Z" });
    expect(past.data.code).toBe("BAD_INPUT");
    const day = await server.call("create_booking", { ...BOOK, start: "2030-06-17" });
    expect(day.data.code).toBe("BAD_INPUT");
    expect(day.data.message).toContain("get_available_slots");
  });

  it("falls back to the booking link when Calendly refuses API booking (403)", async () => {
    const state = {
      inviteeReply: {
        status: 403,
        body: { title: "Permission Denied", message: "Please upgrade your Calendly account." },
      },
    };
    mockFetch(calendlyRoutes(state));
    const res = await server.call("create_booking", BOOK);
    expect(res.data.code).toBe("PRECONDITION");
    expect(res.data.details.reason).toBe("SCHEDULING_API_UNAVAILABLE");
    expect(res.data.message).toContain("create_scheduling_link");
  });

  it("relays Calendly's validation message (400)", async () => {
    const state = {
      inviteeReply: {
        status: 400,
        body: {
          title: "Invalid Argument",
          message: "The supplied parameters are invalid.",
          details: [{ parameter: "invitee.email", message: "is invalid" }],
        },
      },
    };
    mockFetch(calendlyRoutes(state));
    const res = await server.call("create_booking", BOOK);
    expect(res.data.code).toBe("BAD_INPUT");
    expect(res.data.message).toContain("invitee.email: is invalid");
  });

  it("never retries a booking whose outcome is unknown (5xx)", async () => {
    let posts = 0;
    const routes = calendlyRoutes();
    routes.unshift({
      method: "POST",
      path: "/invitees",
      reply: () => {
        posts += 1;
        return { status: 500, body: { title: "Internal Server Error", message: "boom" } };
      },
    });
    mockFetch(routes);
    const res = await server.call("create_booking", BOOK);
    expect(res.data.code).toBe("OUTCOME_UNKNOWN");
    expect(posts).toBe(1);
  });

  it("retries a rate-limited booking once Calendly allows it", async () => {
    let posts = 0;
    const state = {};
    const routes = calendlyRoutes(state);
    const real = routes.find((r) => r.method === "POST" && r.path === "/invitees");
    routes.unshift({
      method: "POST",
      path: "/invitees",
      reply: (ctx) => {
        posts += 1;
        return posts === 1
          ? {
              status: 429,
              body: { title: "Too Many Requests" },
              headers: { "retry-after": "0.01" },
            }
          : real.reply(ctx);
      },
    });
    mockFetch(routes);
    const res = await server.call("create_booking", BOOK);
    expect(res.data.status).toBe("BOOKED");
    expect(posts).toBe(2);
  });
});

describe("list_bookings", () => {
  it("lists the verified customer's upcoming meetings, organization-wide", async () => {
    const { calls } = mockFetch(calendlyRoutes());
    const res = await server.call("list_bookings");
    expect(res.isError).toBe(false);
    expect(res.data.bookings).toEqual([
      {
        bookingUid: "EV-ANA",
        name: "30 Minute Intro Call",
        status: "active",
        start: "2030-06-20T09:00:00.000000Z",
        end: "2030-06-20T09:30:00.000000Z",
        when: "Thu, 20 Jun 2030, 10:00–10:30",
        timeZone: "Europe/Lisbon",
        location: "zoom (https://zoom.us/j/123)",
        hosts: ["Rita Host"],
      },
    ]);
    expect(res.data.summary).toContain("ana@example.com has 1 upcoming meeting(s)");
    const q = calls.find((c) => c.path === "/scheduled_events").query;
    expect(q.get("invitee_email")).toBe("ana@example.com");
    expect(q.get("organization")).toBe(ORG_URI);
    expect(q.get("status")).toBe("active");
    expect(q.get("sort")).toBe("start_time:asc");
  });

  it("falls back to the user's own meetings when not an organization admin, and remembers it", async () => {
    const { calls } = mockFetch(calendlyRoutes({ orgForbidden: true }));
    const first = await server.call("list_bookings");
    expect(first.data.bookings).toHaveLength(1);
    await server.call("list_bookings");
    const searches = calls
      .filter((c) => c.path === "/scheduled_events")
      .map((c) =>
        c.query.get("organization") ? "org" : c.query.get("user") === USER_URI ? "user" : "?",
      );
    expect(searches).toEqual(["org", "user", "user"]);
  });

  it("refuses another person's email for a verified customer", async () => {
    const { calls } = mockFetch(calendlyRoutes());
    const res = await server.call("list_bookings", { attendeeEmail: "bob@example.com" });
    expect(res.data.code).toBe("PRECONDITION");
    expect(res.data.message).toContain("not the verified customer");
    expect(calls).toEqual([]);
  });

  it("refuses an unverified visitor and lets staff look anyone up", async () => {
    mockFetch(calendlyRoutes());
    const anon = await server.call(
      "list_bookings",
      { attendeeEmail: "ana@example.com" },
      ANONYMOUS,
    );
    expect(anon.data.code).toBe("PRECONDITION");
    const staff = await server.call(
      "list_bookings",
      { attendeeEmail: "BOB@example.com" },
      AS_STAFF,
    );
    expect(staff.data.bookings.map((b) => b.bookingUid)).toEqual(["EV-BOB"]);
    const staffNoEmail = await server.call("list_bookings", {}, AS_STAFF);
    expect(staffNoEmail.data.code).toBe("BAD_INPUT");
  });

  it("finds cancelled meetings with the cancellation reason", async () => {
    const state = {
      events: [
        scheduledEvent("EV-ANA", {
          status: "canceled",
          cancellation: { canceled_by: "Ana", reason: "Sick", canceler_type: "invitee" },
        }),
      ],
    };
    mockFetch(calendlyRoutes(state));
    const res = await server.call("list_bookings", { status: "cancelled" });
    expect(res.data.bookings[0]).toMatchObject({
      status: "cancelled",
      cancellation: { by: "Ana", reason: "Sick" },
    });
  });

  it("says so when there are none", async () => {
    mockFetch(calendlyRoutes());
    const res = await server.call("list_bookings", {}, asVerified("zoe@example.com"));
    expect(res.data.bookings).toEqual([]);
    expect(res.data.summary).toBe("No upcoming meetings found for zoe@example.com.");
  });
});

describe("get_booking", () => {
  it("returns the meeting with the customer's own reschedule link", async () => {
    mockFetch(calendlyRoutes());
    const res = await server.call("get_booking", {
      bookingUid: "https://api.calendly.com/scheduled_events/EV-ANA",
    });
    expect(res.isError).toBe(false);
    expect(res.data.booking.bookingUid).toBe("EV-ANA");
    expect(res.data.invitees).toEqual([
      {
        name: "ana",
        email: "ana@example.com",
        status: "active",
        timeZone: "Europe/Lisbon",
        rescheduleUrl: "https://calendly.com/reschedulings/EV-ANA-ana@example.com",
        cancelUrl: "https://calendly.com/cancellations/EV-ANA-ana@example.com",
        answers: [{ question: "Company name", answer: "Acme" }],
      },
    ]);
    expect(res.data.next).toContain("reschedulings/EV-ANA");
  });

  it("hides other invitees of a group meeting from a verified customer", async () => {
    const state = {
      invitees: {
        "EV-ANA": [invitee("EV-ANA", "ana@example.com"), invitee("EV-ANA", "carl@example.com")],
      },
    };
    mockFetch(calendlyRoutes(state));
    const mine = await server.call("get_booking", { bookingUid: "EV-ANA" });
    expect(mine.data.invitees.map((i) => i.email)).toEqual(["ana@example.com"]);
    const staff = await server.call("get_booking", { bookingUid: "EV-ANA" }, AS_STAFF);
    expect(staff.data.invitees).toHaveLength(2);
  });

  it("refuses someone else's meeting without revealing it", async () => {
    mockFetch(calendlyRoutes());
    const res = await server.call("get_booking", { bookingUid: "EV-BOB" });
    expect(res.data.code).toBe("PRECONDITION");
    expect(res.text).not.toContain("bob@example.com");
  });

  it("returns NOT_FOUND for an unknown meeting", async () => {
    mockFetch(calendlyRoutes());
    const res = await server.call("get_booking", { bookingUid: "EV-NOPE" });
    expect(res.data.code).toBe("NOT_FOUND");
  });
});

describe("cancel_booking", () => {
  it("cancels the customer's own upcoming meeting with the reason", async () => {
    const state = {};
    const { calls } = mockFetch(calendlyRoutes(state));
    const res = await server.call("cancel_booking", {
      bookingUid: "EV-ANA",
      cancellationReason: " Can't make it ",
    });
    expect(res.isError).toBe(false);
    expect(res.data.status).toBe("CANCELLED");
    expect(res.data.summary).toContain(
      "Cancelled 30 Minute Intro Call on Thu, 20 Jun 2030, 10:00–10:30",
    );
    expect(state.cancelled).toEqual([{ id: "EV-ANA", body: { reason: "Can't make it" } }]);
    expect(writes(calls)).toEqual(["POST /scheduled_events/EV-ANA/cancellation"]);
  });

  it("refuses someone else's meeting and writes nothing", async () => {
    const { calls } = mockFetch(calendlyRoutes());
    const res = await server.call("cancel_booking", {
      bookingUid: "EV-BOB",
      cancellationReason: "x",
    });
    expect(res.data.code).toBe("PRECONDITION");
    expect(writes(calls)).toEqual([]);
  });

  it("refuses an already cancelled or past meeting", async () => {
    const state = {
      events: [
        scheduledEvent("EV-ANA", { status: "canceled" }),
        scheduledEvent("EV-OLD", {
          start_time: "2020-01-01T10:00:00Z",
          end_time: "2020-01-01T10:30:00Z",
        }),
      ],
      invitees: {
        "EV-ANA": [invitee("EV-ANA", "ana@example.com")],
        "EV-OLD": [invitee("EV-OLD", "ana@example.com")],
      },
    };
    const { calls } = mockFetch(calendlyRoutes(state));
    const done = await server.call("cancel_booking", {
      bookingUid: "EV-ANA",
      cancellationReason: "x",
    });
    expect(done.data.details.reason).toBe("ALREADY_CANCELLED");
    const old = await server.call("cancel_booking", {
      bookingUid: "EV-OLD",
      cancellationReason: "x",
    });
    expect(old.data.details.reason).toBe("IN_THE_PAST");
    expect(writes(calls)).toEqual([]);
  });

  it("will not cancel a group meeting for everyone; offers the customer's own cancel link", async () => {
    const state = {
      invitees: {
        "EV-ANA": [invitee("EV-ANA", "ana@example.com"), invitee("EV-ANA", "carl@example.com")],
      },
    };
    const { calls } = mockFetch(calendlyRoutes(state));
    const res = await server.call("cancel_booking", {
      bookingUid: "EV-ANA",
      cancellationReason: "x",
    });
    expect(res.data.details.reason).toBe("GROUP_EVENT");
    expect(res.data.message).toContain("cancellations/EV-ANA-ana@example.com");
    expect(res.text).not.toContain("carl@example.com");
    expect(writes(calls)).toEqual([]);
  });

  it("needs a reason", async () => {
    const { calls } = mockFetch(calendlyRoutes());
    const res = await server.call("cancel_booking", {
      bookingUid: "EV-ANA",
      cancellationReason: "  ",
    });
    expect(res.data.code).toBe("BAD_INPUT");
    expect(calls).toEqual([]);
  });

  it("refuses an unverified visitor", async () => {
    const { calls } = mockFetch(calendlyRoutes());
    const res = await server.call(
      "cancel_booking",
      { bookingUid: "EV-ANA", cancellationReason: "x" },
      ANONYMOUS,
    );
    expect(res.data.code).toBe("PRECONDITION");
    expect(writes(calls)).toEqual([]);
  });

  it("reports an unconfirmed cancellation as OUTCOME_UNKNOWN", async () => {
    const routes = calendlyRoutes();
    routes.unshift({
      method: "POST",
      path: /cancellation$/,
      reply: () => ({ status: 503, body: null }),
    });
    mockFetch(routes);
    const res = await server.call("cancel_booking", {
      bookingUid: "EV-ANA",
      cancellationReason: "x",
    });
    expect(res.data.code).toBe("OUTCOME_UNKNOWN");
    expect(res.data.message).toContain("list_bookings");
  });
});
