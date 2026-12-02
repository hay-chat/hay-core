/**
 * A member is found by email, and an email typed in the chat is only a claim.
 * Every tool that reads or changes a member's data must act only for the member
 * whose email core verified for the conversation (`_meta["chat.hay/customer"]`),
 * and refuse before calling Spacebring otherwise.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch, asVerified, AS_STAFF, ANONYMOUS } = require("./harness");
const { spacebringRoutes, MEMBER } = require("./fixtures");
const { registerMemberTools } = require("../tools/members");
const { registerBookingTools } = require("../tools/bookings");
const { registerGuestTools } = require("../tools/guests");
const { registerSupportTools } = require("../tools/support");
const { resetCaches } = require("../lib/spacebring");

process.env.SPACEBRING_API_KEY_ID = "key-id";
process.env.SPACEBRING_API_KEY_SECRET = "key-secret";

const BRUNO = {
  id: "mem-2",
  userRef: "user-2",
  status: "active",
  credits: 3,
  user: { id: "user-2", name: "Bruno", surname: "Lima", email: "bruno@example.com" },
};
const BRUNO_BOOKING = {
  id: "bk-bruno",
  resourceRef: "res-blue",
  membershipRefOwner: "mem-2",
  startDate: "2027-06-16T09:00:00.000Z",
  endDate: "2027-06-16T10:00:00.000Z",
};
const BRUNO_VISIT = {
  id: "vis-b",
  userRefHost: "user-2",
  date: "2027-06-15T09:00:00.000Z",
  visitor: { name: "Rita", surname: "Melo", email: "rita@example.com" },
};

/** Every tool that reads or changes one member's data, with valid arguments naming Bruno. */
const MEMBER_TOOLS = [
  ["spacebring_get_member", {}],
  [
    "spacebring_book_space",
    { space: "blue", date: "2027-06-15", start_time: "14:00", duration_minutes: 60 },
  ],
  ["spacebring_move_booking", { booking_id: "bk-bruno", new_start_time: "11:00" }],
  ["spacebring_cancel_booking", { booking_id: "bk-bruno" }],
  [
    "spacebring_invite_guest",
    { guest_name: "Rita Melo", guest_email: "rita@example.com", date: "2027-06-15" },
  ],
  ["spacebring_cancel_guest_visit", { visit_id: "vis-b" }],
];

let server;
let bookings;
let visitsDeleted;
let ticketPosted;
let calls;
beforeEach(() => {
  resetCaches();
  delete process.env.SPACEBRING_LOCATION_REF;
  server = createFakeServer();
  registerMemberTools(server);
  registerBookingTools(server);
  registerGuestTools(server);
  registerSupportTools(server);
  bookings = [{ ...BRUNO_BOOKING }];
  visitsDeleted = [];
  ticketPosted = null;
  ({ calls } = mockFetch(
    spacebringRoutes({
      bookings,
      members: [MEMBER, BRUNO],
      extra: [
        { method: "GET", path: "/visitors/visits/v1", reply: () => ({ visits: [BRUNO_VISIT] }) },
        {
          method: "POST",
          path: "/visitors/visits/v1",
          reply: ({ body }) => ({ visit: { id: "vis-new", ...body.visit } }),
        },
        {
          method: "DELETE",
          path: /^\/visitors\/visits\/v1\/[^/]+$/,
          reply: ({ path }) => {
            visitsDeleted.push(path);
            return { status: 204, body: null };
          },
        },
        { method: "GET", path: "/support/tickets/v1", reply: () => ({ tickets: [] }) },
        {
          method: "POST",
          path: "/support/tickets/v1",
          reply: ({ body }) => {
            ticketPosted = body.ticket;
            return { ticket: { id: "t-1", status: "open", ...body.ticket } };
          },
        },
        { method: "GET", path: "/resources/v1/res-blue", reply: () => ({}) },
      ],
    }),
  ));
});

const parseError = (res) => {
  expect(res.isError).toBe(true);
  return JSON.parse(res.text);
};

describe("member tools refuse an unverified conversation", () => {
  it.each(MEMBER_TOOLS)("%s refuses with no verified identity", async (name, args) => {
    const err = parseError(
      await server.call(name, { ...args, member_email: "bruno@example.com" }, ANONYMOUS),
    );
    expect(err.code).toBe("PRECONDITION");
    expect(err.message).toContain("not verified");
    // Refused before Spacebring is asked anything about the member.
    expect(calls).toEqual([]);
  });

  it.each(MEMBER_TOOLS)("%s refuses when core sent no identity at all", async (name, args) => {
    const err = parseError(
      await server.call(name, { ...args, member_email: "bruno@example.com" }, {}),
    );
    expect(err.code).toBe("PRECONDITION");
    expect(calls).toEqual([]);
  });
});

describe("member tools refuse another member's email", () => {
  it.each(MEMBER_TOOLS)("%s, verified as Ana, refuses to act for Bruno", async (name, args) => {
    const err = parseError(
      await server.call(
        name,
        { ...args, member_email: "bruno@example.com" },
        asVerified("ana@example.com"),
      ),
    );
    expect(err.code).toBe("PRECONDITION");
    expect(err.message).toContain("not the verified member");
    expect(calls).toEqual([]);
  });

  it("never reads, moves or cancels Bruno's booking for Ana, even by its id", async () => {
    for (const name of ["spacebring_move_booking", "spacebring_cancel_booking"]) {
      const res = await server.call(
        name,
        { booking_id: "bk-bruno", new_start_time: "11:00" },
        asVerified("ana@example.com"),
      );
      expect(res.isError).toBe(true);
    }
    expect(bookings).toEqual([BRUNO_BOOKING]);
    expect(calls.filter((c) => c.method !== "GET")).toEqual([]);
  });

  it("never cancels Bruno's guest for Ana, even by its id", async () => {
    const res = await server.call(
      "spacebring_cancel_guest_visit",
      { visit_id: "vis-b" },
      asVerified("ana@example.com"),
    );
    expect(res.isError).toBe(true);
    expect(visitsDeleted).toEqual([]);
  });
});

describe("a verified member", () => {
  it("is looked up by the verified email without typing it", async () => {
    const res = await server.call("spacebring_get_member", {}, asVerified("Bruno@Example.com"));
    expect(res.isError).toBe(false);
    expect(res.data.member).toMatchObject({ email: "bruno@example.com" });
    const lookups = calls.filter((c) => c.path === "/community/memberships/v1");
    expect(lookups.map((c) => c.query.get("userEmail"))).toEqual(["bruno@example.com"]);
  });

  it("may repeat their own email in any case", async () => {
    const res = await server.call(
      "spacebring_cancel_booking",
      { member_email: " BRUNO@example.com ", booking_id: "bk-bruno" },
      asVerified("bruno@example.com"),
    );
    expect(res.data.status).toBe("CANCELLED");
    expect(bookings).toEqual([]);
  });

  it("is refused when the verified identity has no email (a phone-only channel)", async () => {
    const err = parseError(
      await server.call(
        "spacebring_get_member",
        {},
        asVerified(null, { phone: "+351 912 345 678" }),
      ),
    );
    expect(err.code).toBe("PRECONDITION");
    expect(err.message).toContain("no email on file");
    expect(calls).toEqual([]);
  });

  it("with no membership is told not to try another email", async () => {
    const err = parseError(
      await server.call("spacebring_get_member", {}, asVerified("stranger@example.com")),
    );
    expect(err.code).toBe("NOT_FOUND");
    expect(err.message).toContain("Do not look the member up by another email");
  });
});

describe("staff (playground)", () => {
  it("may act for the member they name", async () => {
    const res = await server.call(
      "spacebring_get_member",
      { member_email: "bruno@example.com" },
      AS_STAFF,
    );
    expect(res.data.member).toMatchObject({ email: "bruno@example.com" });
  });

  it("must name a member", async () => {
    const err = parseError(await server.call("spacebring_get_member", {}, AS_STAFF));
    expect(err.code).toBe("BAD_INPUT");
  });
});

describe("spacebring_report_issue", () => {
  const REPORT = { description: "The AC in the Blue Room is not cooling" };

  it("files a fault from an unverified visitor without a member's name", async () => {
    const res = await server.call(
      "spacebring_report_issue",
      { ...REPORT, member_email: "bruno@example.com" },
      ANONYMOUS,
    );
    expect(res.isError).toBe(false);
    expect(ticketPosted.userRefRequester).toBeUndefined();
    expect(res.data.summary).toContain("not verified");
    expect(calls.some((c) => c.path === "/community/memberships/v1")).toBe(false);
  });

  it("files it under the verified member", async () => {
    const res = await server.call(
      "spacebring_report_issue",
      REPORT,
      asVerified("bruno@example.com"),
    );
    expect(ticketPosted.userRefRequester).toBe("user-2");
    expect(res.data.summary).toContain("on behalf of Bruno Lima");
  });

  it("refuses to file it in another member's name", async () => {
    const err = parseError(
      await server.call(
        "spacebring_report_issue",
        { ...REPORT, member_email: "bruno@example.com" },
        asVerified("ana@example.com"),
      ),
    );
    expect(err.code).toBe("PRECONDITION");
    expect(ticketPosted).toBeNull();
  });

  it("still files it when the verified person is not a member", async () => {
    const res = await server.call(
      "spacebring_report_issue",
      REPORT,
      asVerified("stranger@example.com"),
    );
    expect(res.isError).toBe(false);
    expect(ticketPosted.userRefRequester).toBeUndefined();
  });
});

describe("missing ids never match", () => {
  it("does not treat host-less visits as the member's when Spacebring omits their user id", async () => {
    const NO_USER = { id: "mem-3", status: "active", user: { email: "carla@example.com" } };
    mockFetch(
      spacebringRoutes({
        members: [NO_USER],
        extra: [
          {
            method: "GET",
            path: "/visitors/visits/v1",
            reply: () => ({ visits: [{ id: "vis-x", date: "2027-06-15T09:00:00.000Z" }] }),
          },
          {
            method: "DELETE",
            path: /^\/visitors\/visits\/v1\/[^/]+$/,
            reply: ({ path }) => {
              visitsDeleted.push(path);
              return { status: 204, body: null };
            },
          },
        ],
      }),
    );
    const res = await server.call(
      "spacebring_cancel_guest_visit",
      { visit_id: "vis-x" },
      asVerified("carla@example.com"),
    );
    expect(res.isError).toBe(true);
    expect(visitsDeleted).toEqual([]);
  });

  it("does not treat an owner-less booking as the member's when the membership has no id", async () => {
    const NO_ID = { status: "active", userRef: "user-4", user: { email: "dora@example.com" } };
    const ORPHAN = { ...BRUNO_BOOKING, id: "bk-orphan", membershipRefOwner: undefined };
    const all = [ORPHAN];
    mockFetch(spacebringRoutes({ members: [NO_ID], bookings: all }));
    const res = await server.call(
      "spacebring_cancel_booking",
      { booking_id: "bk-orphan" },
      asVerified("dora@example.com"),
    );
    expect(res.isError).toBe(true);
    expect(all).toHaveLength(1);
  });
});
