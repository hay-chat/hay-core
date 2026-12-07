import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch, writes } = require("./harness");
const { calendlyRoutes, INTRO } = require("./fixtures");
const { registerSchedulingTools } = require("../tools/scheduling");
const { resetCaches } = require("../lib/calendly");

process.env.CALENDLY_ACCESS_TOKEN = "test-token";

let server;
beforeEach(() => {
  resetCaches();
  server = createFakeServer();
  registerSchedulingTools(server);
});

describe("list_event_types", () => {
  it("lists the connected user's active event types with a relayable summary", async () => {
    const { calls } = mockFetch(calendlyRoutes());
    const res = await server.call("list_event_types");
    expect(res.isError).toBe(false);
    expect(res.data.eventTypes.map((et) => et.name)).toEqual([
      "30 Minute Intro Call",
      "Paid Consultation",
      "Home Visit",
    ]);
    expect(res.data.eventTypes[0]).toMatchObject({
      id: "ET-INTRO",
      durationMinutes: 30,
      locations: ["zoom_conference"],
    });
    expect(res.data.eventTypes[1].paid).toBe(true);
    expect(res.data.summary).toContain("30 Minute Intro Call (30 min)");
    const list = calls.find((c) => c.path === "/event_types");
    expect(list.query.get("active")).toBe("true");
    expect(list.init.headers.Authorization).toBe("Bearer test-token");
  });

  it("filters by the customer's words and says what else exists", async () => {
    mockFetch(calendlyRoutes());
    const hit = await server.call("list_event_types", { search: "visit" });
    expect(hit.data.eventTypes.map((et) => et.name)).toEqual(["Home Visit"]);
    const miss = await server.call("list_event_types", { search: "massage" });
    expect(miss.data.eventTypes).toEqual([]);
    expect(miss.data.summary).toContain('No event type matches "massage"');
  });

  it("maps an expired connection to AUTH_FAILED", async () => {
    mockFetch([
      {
        path: "/users/me",
        reply: () => ({
          status: 401,
          body: { title: "Unauthenticated", message: "The access token is invalid" },
        }),
      },
    ]);
    const res = await server.call("list_event_types");
    expect(res.isError).toBe(true);
    expect(res.data.code).toBe("AUTH_FAILED");
    expect(res.data.message).toContain("reconnected");
  });
});

describe("get_available_slots", () => {
  it("resolves the event type by name and returns UTC starts with local times", async () => {
    const { calls } = mockFetch(calendlyRoutes());
    const res = await server.call("get_available_slots", {
      eventType: "intro call",
      start: "2030-06-17",
      end: "2030-06-17",
    });
    expect(res.isError).toBe(false);
    expect(res.data.timeZone).toBe("Europe/Lisbon");
    expect(res.data.slots.map((s) => s.start)).toEqual([
      "2030-06-17T09:00:00Z",
      "2030-06-17T13:00:00Z",
      "2030-06-17T13:30:00Z",
    ]);
    expect(res.data.slots[1].local).toBe("Mon, 17 Jun 2030, 14:00");
    expect(res.data.summary).toContain("2030-06-17: 10:00, 14:00, 14:30");
    const q = calls.find((c) => c.path === "/event_type_available_times").query;
    expect(q.get("event_type")).toBe(INTRO.uri);
    // A whole local day: Lisbon midnight to the next midnight.
    expect(q.get("start_time")).toBe("2030-06-16T23:00:00.000Z");
    expect(q.get("end_time")).toBe("2030-06-17T23:00:00.000Z");
  });

  it("reads times in the customer's time zone", async () => {
    mockFetch(calendlyRoutes());
    const res = await server.call("get_available_slots", {
      eventType: "ET-INTRO",
      start: "2030-06-17",
      end: "2030-06-18",
      timeZone: "America/New_York",
    });
    expect(res.data.slots[0].local).toBe("Mon, 17 Jun 2030, 05:00");
  });

  it("never asks Calendly for a start in the past and caps the range at 31 days", async () => {
    const { calls } = mockFetch(calendlyRoutes());
    const res = await server.call("get_available_slots", {
      eventType: "intro",
      start: "2020-01-01",
      end: "2031-01-01",
    });
    expect(res.isError).toBe(false);
    const q = calls.find((c) => c.path === "/event_type_available_times").query;
    const from = new Date(q.get("start_time"));
    const to = new Date(q.get("end_time"));
    expect(from.getTime()).toBeGreaterThan(Date.now());
    expect(to - from).toBe(31 * 24 * 60 * 60 * 1000);
    expect(res.data.note).toContain("31 days");
  });

  it("asks which meeting when several match, without searching", async () => {
    const { calls } = mockFetch(calendlyRoutes());
    const res = await server.call("get_available_slots", {});
    expect(res.data.code).toBe("BAD_INPUT");
    expect(res.data.details.matches).toHaveLength(3);
    expect(calls.some((c) => c.path === "/event_type_available_times")).toBe(false);
  });

  it("returns NOT_FOUND with the real options for an unknown meeting", async () => {
    mockFetch(calendlyRoutes());
    const res = await server.call("get_available_slots", { eventType: "massage" });
    expect(res.data.code).toBe("NOT_FOUND");
    expect(res.data.message).toContain("30 Minute Intro Call, Paid Consultation, Home Visit");
  });

  it("refuses an unknown time zone and an end before the start", async () => {
    mockFetch(calendlyRoutes());
    const tz = await server.call("get_available_slots", {
      eventType: "intro",
      timeZone: "Mars/Base",
    });
    expect(tz.data.code).toBe("BAD_INPUT");
    const range = await server.call("get_available_slots", {
      eventType: "intro",
      start: "2030-06-18",
      end: "2030-06-10",
    });
    expect(range.data.code).toBe("BAD_INPUT");
  });

  it("says plainly when nothing is open", async () => {
    mockFetch(calendlyRoutes({ slots: [] }));
    const res = await server.call("get_available_slots", {
      eventType: "intro",
      start: "2030-07-01",
    });
    expect(res.data.slots).toEqual([]);
    expect(res.data.summary).toContain("has no open times");
  });

  it("retries a rate-limited read, honouring Retry-After", async () => {
    let hits = 0;
    const routes = calendlyRoutes();
    routes.unshift({
      path: "/event_type_available_times",
      reply: () => {
        hits += 1;
        return hits === 1
          ? {
              status: 429,
              body: { title: "Too Many Requests", message: "slow down" },
              headers: { "retry-after": "0.01" },
            }
          : { collection: [], pagination: {} };
      },
    });
    mockFetch(routes);
    const res = await server.call("get_available_slots", {
      eventType: "intro",
      start: "2030-07-01",
    });
    expect(res.isError).toBe(false);
    expect(hits).toBe(2);
  });
});

describe("create_scheduling_link", () => {
  it("creates a single-use link owned by the event type", async () => {
    const state = {};
    const { calls } = mockFetch(calendlyRoutes(state));
    const res = await server.call("create_scheduling_link", { eventType: "intro" });
    expect(res.isError).toBe(false);
    expect(res.data.bookingUrl).toBe("https://calendly.com/d/abcd-1234/intro");
    expect(res.data.summary).toContain("one-time link to book a 30 Minute Intro Call");
    expect(state.links).toEqual([
      { max_event_count: 1, owner: INTRO.uri, owner_type: "EventType" },
    ]);
    expect(writes(calls)).toEqual(["POST /scheduling_links"]);
  });

  it("explains a missing permission (403)", async () => {
    const routes = calendlyRoutes();
    routes.unshift({
      method: "POST",
      path: "/scheduling_links",
      reply: () => ({
        status: 403,
        body: { title: "Permission Denied", message: "Insufficient scope" },
      }),
    });
    mockFetch(routes);
    const res = await server.call("create_scheduling_link", { eventType: "intro" });
    expect(res.data.code).toBe("SCOPE_MISSING");
    expect(res.data.message).toContain("Insufficient scope");
  });

  it("turns an unanswered POST into a retryable error (a duplicate link harms nobody)", async () => {
    const routes = calendlyRoutes();
    routes.unshift({
      method: "POST",
      path: "/scheduling_links",
      reply: () => ({ status: 502, body: null }),
    });
    mockFetch(routes);
    const res = await server.call("create_scheduling_link", { eventType: "intro" });
    expect(res.data.code).toBe("PROVIDER_DOWN");
    expect(res.data.retryable).toBe(true);
  });
});
