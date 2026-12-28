import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch, asVerified, AS_STAFF, ANONYMOUS } = require("./harness");
const {
  guestyRoutes,
  reservation,
  isoDay,
  GUEST,
  DOOR_CODE,
  KEY_CODE,
  STREET,
  RES_ID,
  LISTING_ID,
  CONVERSATION_ID,
} = require("./fixtures");
const { registerReservationTools, issueType, priority } = require("../tools/reservations");
const { resetToken, settings } = require("../lib/client");

process.env.GUESTY_ACCESS_TOKEN = "tok-env";
process.env.GUESTY_TOKEN_EXPIRES_AT = new Date(Date.now() + 20 * 3600 * 1000).toISOString();
process.env.GUESTY_CLIENT_ID = "client-id";
process.env.GUESTY_CLIENT_SECRET = "client-secret";
process.env.GUESTY_CHECKIN_DAYS_BEFORE = "2";
settings.retryDelayMs = 0;

const CODE = "HMABCD1234";
const BY_LAST_NAME = { confirmationCode: CODE, lastName: "lima" };

let server;
beforeEach(() => {
  resetToken();
  server = createFakeServer();
  registerReservationTools(server);
});

const writes = (calls) => calls.filter((c) => c.method === "POST");
/** Every secret the gate protects; none may leak in an un-gated reply. */
const SECRETS = [DOOR_CODE, KEY_CODE, STREET, "Rua das Flores", "0100", GUEST.email, "ana@example.com", "98765"];

describe("the reservation gate", () => {
  it("opens the reservation with the code and the last name (accents/case ignored)", async () => {
    mockFetch(guestyRoutes());
    const res = await server.call("guesty_find_reservation", { confirmationCode: CODE, lastName: " LÍMA " });
    expect(res.isError).toBe(false);
    expect(res.data.confirmationCode).toBe(CODE);
  });

  it("accepts the booking email or phone instead of the last name", async () => {
    mockFetch(guestyRoutes());
    const byEmail = await server.call("guesty_find_reservation", { confirmationCode: CODE, email: " Ana@Example.com" });
    expect(byEmail.isError).toBe(false);
    const byPhone = await server.call("guesty_find_reservation", { confirmationCode: CODE, phone: "(11) 98765-4321" });
    expect(byPhone.isError).toBe(false);
  });

  it("opens it for the verified guest and for staff without extra details", async () => {
    mockFetch(guestyRoutes());
    const verified = await server.call("guesty_find_reservation", { confirmationCode: CODE }, asVerified("ana@example.com"));
    expect(verified.isError).toBe(false);
    const staff = await server.call("guesty_find_reservation", { confirmationCode: CODE }, AS_STAFF);
    expect(staff.isError).toBe(false);
  });

  it("asks for details before any request when nothing was given", async () => {
    const { calls } = mockFetch(guestyRoutes());
    const res = await server.call("guesty_find_reservation", { confirmationCode: CODE }, ANONYMOUS);
    expect(res.error).toMatchObject({ code: "PRECONDITION", details: { reason: "IDENTITY_REQUIRED" } });
    expect(calls).toHaveLength(0);
  });

  it("answers a wrong last name and an unknown code the same way, leaking nothing", async () => {
    mockFetch(guestyRoutes());
    const wrongName = await server.call("guesty_find_reservation", { confirmationCode: CODE, lastName: "Smith" });
    const wrongCode = await server.call("guesty_find_reservation", { confirmationCode: "HMZZZZ9999", lastName: "Lima" });
    expect(wrongName.error.code).toBe("NOT_FOUND");
    expect(wrongName.error.message).toBe(wrongCode.error.message);
    for (const secret of [...SECRETS, "Ana", "Alfama"]) expect(wrongName.text).not.toContain(secret);
  });

  it("refuses a verified guest asking about someone else's booking", async () => {
    mockFetch(guestyRoutes());
    const res = await server.call("guesty_find_reservation", { confirmationCode: CODE }, asVerified("bruno@example.com"));
    expect(res.error.code).toBe("NOT_FOUND");
  });

  it("does not match a one-letter or first name as the last name", async () => {
    mockFetch(guestyRoutes());
    for (const lastName of ["l", "Ana"]) {
      const res = await server.call("guesty_find_reservation", { confirmationCode: CODE, lastName });
      expect(res.error.code).toBe("NOT_FOUND");
    }
  });

  it("matches the whole last name or its final word, never a particle", async () => {
    mockFetch(guestyRoutes({ guest: { ...GUEST, lastName: "da Silva", fullName: "Ana da Silva" } }));
    const find = (lastName) =>
      server.call("guesty_find_reservation", { confirmationCode: CODE, lastName });
    expect((await find("da")).error?.code).toBe("NOT_FOUND");
    expect((await find("Silva")).isError).toBe(false);
    expect((await find("da silva")).isError).toBe(false);
  });

  it("matches a two-letter last name", async () => {
    mockFetch(guestyRoutes({ guest: { ...GUEST, lastName: "Li", fullName: "Ana Li" } }));
    const find = (lastName) =>
      server.call("guesty_find_reservation", { confirmationCode: CODE, lastName });
    expect((await find("Li")).isError).toBe(false);
    expect((await find("L")).error?.code).toBe("NOT_FOUND");
  });

  it("finds a code typed in lower case or with a leading #", async () => {
    const { calls } = mockFetch(guestyRoutes());
    const res = await server.call("guesty_find_reservation", { confirmationCode: "#hmabcd1234", lastName: "Lima" });
    expect(res.isError).toBe(false);
    expect(calls[0].query.get("filter[confirmationCode]")).toBe("hmabcd1234,HMABCD1234");
  });
});

describe("guesty_find_reservation", () => {
  it("returns the stay with channel, guests and payment, and no door code or contact data", async () => {
    const { calls } = mockFetch(guestyRoutes());
    const res = await server.call("guesty_find_reservation", BY_LAST_NAME);
    expect(res.data).toMatchObject({
      reservationId: RES_ID,
      status: "confirmed",
      statusLabel: "Confirmed",
      channel: "Airbnb",
      listing: { listingId: LISTING_ID, title: "Alfama Sunset Loft" },
      nights: 3,
      checkInTime: "15:00",
      guests: { total: 3, adults: 2, children: 1 },
      guestFirstName: "Ana",
      payment: { total: 430, balance: null, currency: "EUR", paidThrough: "Airbnb" },
    });
    expect(res.data.summary).toContain("booked via Airbnb");
    expect(res.data.summary).toContain("Paid through Airbnb");
    expect(res.data.next).toContain("guesty_get_check_in_details");
    for (const secret of SECRETS) expect(res.text).not.toContain(secret);
    expect(calls[0].headers.Authorization).toBe("Bearer tok-env");
    // The listing is read with a field projection that leaves out the address.
    const listingCall = calls.find((c) => c.path === `/v1/listings/${LISTING_ID}`);
    expect(listingCall.query.get("fields")).not.toContain("address");
  });

  it("reports a folio balance for a direct booking when accounting is on", async () => {
    mockFetch(
      guestyRoutes({
        reservations: [reservation({ channel: "manual", source: "manual", channelMetadata: undefined })],
        balance: { currency: "EUR", balance: 215, ledgers: [] },
      }),
    );
    const res = await server.call("guesty_find_reservation", BY_LAST_NAME);
    expect(res.data.channel).toBe("Direct booking");
    expect(res.data.payment).toEqual({ total: 430, balance: 215, currency: "EUR", paidThrough: null });
    expect(res.data.next).toContain("confirm with the team");
  });

  it("still answers when Guesty shares no payment data", async () => {
    mockFetch(
      guestyRoutes({
        reservations: [reservation({ channel: "manual", channelMetadata: undefined })],
        folio: { status: 403, body: { error: { message: "Forbidden" } } },
      }),
    );
    const res = await server.call("guesty_find_reservation", BY_LAST_NAME);
    expect(res.isError).toBe(false);
    expect(res.data.payment.total).toBeNull();
    expect(res.data.next).toContain("payment questions");
  });

  it("maps a rejected token to AUTH_FAILED after one renewal", async () => {
    const routes = guestyRoutes();
    routes.unshift({ path: "/v1/reservations-v3/search", reply: () => ({ status: 401, body: { message: "Unauthorized" } }) });
    const { calls } = mockFetch(routes);
    const res = await server.call("guesty_find_reservation", BY_LAST_NAME);
    expect(res.error.code).toBe("AUTH_FAILED");
    expect(calls.filter((c) => c.path === "/oauth2/token")).toHaveLength(1);
  });

  it("maps a persistent 429 to RATE_LIMITED", async () => {
    const routes = guestyRoutes();
    routes.unshift({ path: "/v1/reservations-v3/search", reply: () => ({ status: 429, body: {} }) });
    const { calls } = mockFetch(routes);
    const res = await server.call("guesty_find_reservation", BY_LAST_NAME);
    expect(res.error.code).toBe("RATE_LIMITED");
    expect(calls.filter((c) => c.path === "/v1/reservations-v3/search")).toHaveLength(4);
  });
});

describe("guesty_get_check_in_details", () => {
  it("gives the verified-by-details guest the address, instructions and door code", async () => {
    const { calls } = mockFetch(guestyRoutes());
    const res = await server.call("guesty_get_check_in_details", BY_LAST_NAME);
    expect(res.isError).toBe(false);
    expect(res.data.address.full).toBe(STREET);
    expect(res.data.entry.primary).toContain("Smart lock");
    expect(res.data.doorCodes).toEqual([{ code: DOOR_CODE, backup: false, validFrom: null, validUntil: null }]);
    expect(res.data.keyCode).toBe(KEY_CODE);
    expect(res.data.summary).toContain(`Door code: ${DOOR_CODE}`);
    expect(calls.find((c) => c.path === "/v1/guest-code").query.get("reservationId")).toBe(RES_ID);
  });

  it("adds the backup code from the arrival day", async () => {
    mockFetch(guestyRoutes({ reservations: [reservation({ checkInDateLocalized: isoDay(-1) })] }));
    const res = await server.call("guesty_get_check_in_details", BY_LAST_NAME);
    expect(res.data.doorCodes.map((c) => c.code)).toEqual([DOOR_CODE, "9999"]);
  });

  it("shares nothing without a matching gate, and never calls the lock API", async () => {
    const { calls } = mockFetch(guestyRoutes());
    for (const args of [
      { confirmationCode: CODE },
      { confirmationCode: CODE, lastName: "Smith" },
      { confirmationCode: CODE, email: "someone@example.com" },
    ]) {
      const res = await server.call("guesty_get_check_in_details", args);
      expect(res.isError).toBe(true);
      for (const secret of SECRETS) expect(res.text).not.toContain(secret);
    }
    expect(calls.some((c) => c.path === "/v1/guest-code")).toBe(false);
    expect(calls.some((c) => c.path.startsWith("/v1/listings"))).toBe(false);
  });

  it("refuses an unconfirmed reservation even for the right guest", async () => {
    for (const status of ["inquiry", "reserved", "awaiting_payment", "canceled"]) {
      const { calls } = mockFetch(guestyRoutes({ reservations: [reservation({ status })] }));
      const res = await server.call("guesty_get_check_in_details", BY_LAST_NAME);
      expect(res.error).toMatchObject({ code: "PRECONDITION", details: { reason: "NOT_CONFIRMED" } });
      for (const secret of SECRETS) expect(res.text).not.toContain(secret);
      expect(calls.some((c) => c.path === "/v1/guest-code")).toBe(false);
    }
  });

  it("waits until a few days before arrival and stops after check-out", async () => {
    mockFetch(guestyRoutes({ reservations: [reservation({ checkInDateLocalized: isoDay(10), checkOutDateLocalized: isoDay(12) })] }));
    const early = await server.call("guesty_get_check_in_details", BY_LAST_NAME);
    expect(early.error).toMatchObject({ code: "PRECONDITION", details: { reason: "TOO_EARLY", availableFrom: isoDay(8) } });
    for (const secret of SECRETS) expect(early.text).not.toContain(secret);

    mockFetch(guestyRoutes({ reservations: [reservation({ checkInDateLocalized: isoDay(-6), checkOutDateLocalized: isoDay(-3) })] }));
    const late = await server.call("guesty_get_check_in_details", BY_LAST_NAME);
    expect(late.error.details.reason).toBe("STAY_ENDED");
  });

  it("falls back to the key code when no smart lock is connected", async () => {
    mockFetch(guestyRoutes({ codes: { status: 404, body: { error: { message: "Can't find reservation" } } } }));
    const res = await server.call("guesty_get_check_in_details", BY_LAST_NAME);
    expect(res.data.doorCodes).toEqual([]);
    expect(res.data.summary).toContain(`Door code: ${KEY_CODE}`);
  });
});

describe("guesty_add_reservation_note", () => {
  it("adds an internal comment after the gate", async () => {
    const { calls } = mockFetch(guestyRoutes());
    const res = await server.call("guesty_add_reservation_note", { ...BY_LAST_NAME, note: "Late arrival, around 23:00" });
    expect(res.data).toMatchObject({ added: true, confirmationCode: CODE });
    const post = writes(calls)[0];
    expect(post.path).toBe(`/v1/reservations-v3/${RES_ID}/comments`);
    expect(post.body).toEqual({ body: "Hay.chat assistant: Late arrival, around 23:00" });
  });

  it("writes nothing when the gate fails or the note is empty", async () => {
    const { calls } = mockFetch(guestyRoutes());
    const wrong = await server.call("guesty_add_reservation_note", { confirmationCode: CODE, lastName: "Smith", note: "x" });
    expect(wrong.error.code).toBe("NOT_FOUND");
    const empty = await server.call("guesty_add_reservation_note", { ...BY_LAST_NAME, note: "  " });
    expect(empty.error.code).toBe("BAD_INPUT");
    expect(writes(calls)).toHaveLength(0);
  });

  it("does not replay a comment Guesty may have stored (5xx → OUTCOME_UNKNOWN)", async () => {
    const routes = guestyRoutes();
    routes.unshift({ method: "POST", path: `/v1/reservations-v3/${RES_ID}/comments`, reply: () => ({ status: 502, body: {} }) });
    const { calls } = mockFetch(routes);
    const res = await server.call("guesty_add_reservation_note", { ...BY_LAST_NAME, note: "Needs a cot" });
    expect(res.error.code).toBe("OUTCOME_UNKNOWN");
    expect(writes(calls)).toHaveLength(1);
  });
});

describe("guesty_hand_off_to_team", () => {
  it("posts an internal note (not a message to the guest) in the inbox conversation", async () => {
    const { calls } = mockFetch(guestyRoutes());
    const res = await server.call("guesty_hand_off_to_team", { ...BY_LAST_NAME, message: "Asks for early check-in at 11:00" });
    expect(res.data).toMatchObject({ handedOff: true, where: "inbox_conversation" });
    const post = writes(calls)[0];
    expect(post.path).toBe(`/v1/communication/conversations/${CONVERSATION_ID}/posts`);
    expect(post.body).toEqual({ module: { type: "note" }, body: "Hay.chat assistant: Asks for early check-in at 11:00" });
    expect(calls.some((c) => c.path.endsWith("/send-message"))).toBe(false);
  });

  it("falls back to a reservation comment when the booking has no conversation", async () => {
    const { calls } = mockFetch(guestyRoutes({ conversationId: null }));
    const res = await server.call("guesty_hand_off_to_team", { ...BY_LAST_NAME, message: "Refund request" });
    expect(res.data.where).toBe("reservation_comment");
    expect(writes(calls)[0].path).toBe(`/v1/reservations-v3/${RES_ID}/comments`);
  });

  it("writes nothing for a guest who fails the gate", async () => {
    const { calls } = mockFetch(guestyRoutes());
    const res = await server.call("guesty_hand_off_to_team", { confirmationCode: CODE, phone: "+1 202 555 0199", message: "hi" });
    expect(res.error.code).toBe("NOT_FOUND");
    expect(writes(calls)).toHaveLength(0);
  });
});

describe("guesty_report_issue", () => {
  it("creates a task linked to the reservation and property, typed and prioritised", async () => {
    const { calls } = mockFetch(guestyRoutes());
    const res = await server.call("guesty_report_issue", {
      ...BY_LAST_NAME,
      issue: "The shower has no hot water",
      urgency: "urgent!",
    });
    expect(res.data).toMatchObject({ reported: true, taskId: "task-1", type: "maintenance", priority: "high" });
    const post = writes(calls)[0];
    expect(post.path).toBe("/v1/tasks-open-api/create-single-task");
    expect(post.body).toMatchObject({
      title: "Guest report: The shower has no hot water",
      type: "maintenance",
      priority: "high",
      listingId: LISTING_ID,
      reservationId: RES_ID,
    });
  });

  it("maps free-text categories and urgencies", () => {
    expect(issueType("cleaning", "")).toBe("cleaning");
    expect(issueType(undefined, "Can't open the door")).toBe("check-in");
    expect(issueType(undefined, "No toilet paper left")).toBe("inventory");
    expect(issueType("wifi", "")).toBe("maintenance");
    expect(issueType(undefined, "The neighbours are loud")).toBe("issue");
    expect(priority(undefined)).toBe("medium");
    expect(priority("low")).toBe("low");
    expect(priority("I don't know")).toBe("medium");
  });

  it("surfaces a task permission problem as an instruction", async () => {
    const routes = guestyRoutes();
    routes.unshift({ method: "POST", path: "/v1/tasks-open-api/create-single-task", reply: () => ({ status: 403, body: {} }) });
    mockFetch(routes);
    const res = await server.call("guesty_report_issue", { ...BY_LAST_NAME, issue: "Broken AC" });
    expect(res.error.code).toBe("SCOPE_MISSING");
    expect(res.error.message).toContain("not allowed");
  });
});
