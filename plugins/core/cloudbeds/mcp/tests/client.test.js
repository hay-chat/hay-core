import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { cbGet, cbPost, cbPut, formEncode, timing } = require("../lib/client");
const { response } = require("./harness");

async function failure(promise) {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  throw new Error("expected the call to fail");
}

/** A fetch stub answering from a queue; records every request. */
function queue(...replies) {
  const calls = [];
  global.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    const next = replies.shift();
    if (next instanceof Error) throw next;
    return next;
  };
  return calls;
}

const waits = [];
beforeEach(() => {
  process.env.CLOUDBEDS_ACCESS_TOKEN = "cbat_test";
  delete process.env.CLOUDBEDS_PROPERTY_ID;
  waits.length = 0;
  timing.sleep = async (ms) => {
    waits.push(ms);
  };
});

describe("cbRequest", () => {
  it("sends the key as a bearer token to API v1.3", async () => {
    const calls = queue(response(200, { success: true, data: [] }));
    await cbGet("/getHotels", { propertyIDs: ["1", "2"], empty: "" });
    expect(calls[0].url).toBe("https://api.cloudbeds.com/api/v1.3/getHotels?propertyIDs=1%2C2");
    expect(calls[0].init.headers).toEqual({
      Authorization: "Bearer cbat_test",
      Accept: "application/json",
    });
  });

  it("adds the configured property as propertyID and X-PROPERTY-ID", async () => {
    process.env.CLOUDBEDS_PROPERTY_ID = "200001";
    const calls = queue(response(200, { success: true }));
    await cbPost("/postReservationNote", { reservationID: "R1", reservationNote: "hi" });
    expect(calls[0].url).toBe("https://api.cloudbeds.com/api/v1.3/postReservationNote");
    expect(calls[0].init.headers["X-PROPERTY-ID"]).toBe("200001");
    expect(calls[0].init.headers["Content-Type"]).toBe("application/x-www-form-urlencoded");
    expect(Object.fromEntries(new URLSearchParams(calls[0].init.body))).toEqual({
      propertyID: "200001",
      reservationID: "R1",
      reservationNote: "hi",
    });
  });

  it("calls v2 paths on the same host without the v1.3 prefix or propertyID", async () => {
    process.env.CLOUDBEDS_PROPERTY_ID = "200001";
    const calls = queue(response(200, { policyText: "x" }));
    await cbGet("/smart-policies/v1/reservations/R1/policy-information", {}, { v2: true });
    expect(calls[0].url).toBe(
      "https://api.cloudbeds.com/smart-policies/v1/reservations/R1/policy-information",
    );
    expect(calls[0].init.headers["X-PROPERTY-ID"]).toBe("200001");
  });

  it("form-encodes arrays of objects with brackets", () => {
    const body = formEncode({
      reservationID: "R1",
      modifiedByGuest: true,
      rooms: [{ roomTypeID: "11", adults: 2 }],
    });
    expect(decodeURIComponent(body)).toBe(
      "reservationID=R1&modifiedByGuest=true&rooms[0][roomTypeID]=11&rooms[0][adults]=2",
    );
  });

  it("turns success:false 'not found' into NOT_FOUND", async () => {
    queue(response(200, { success: false, message: "Reservation not found" }));
    const err = await failure(cbGet("/getReservation", { reservationID: "X" }));
    expect(err.code).toBe("NOT_FOUND");
    expect(err.notFound).toBe(true);
  });

  it("maps 401 and an inactive approving user to AUTH_FAILED", async () => {
    queue(response(401, { error: "access_denied", message: "denied" }));
    expect((await failure(cbGet("/getHotels"))).code).toBe("AUTH_FAILED");
    queue(
      response(200, {
        success: false,
        message: "User who approved this connection is not active anymore",
      }),
    );
    const err = await failure(cbGet("/getHotels"));
    expect(err.code).toBe("AUTH_FAILED");
    expect(err.message).toMatch(/reconnect/);
  });

  it("maps 403 to SCOPE_MISSING", async () => {
    queue(response(403, { message: "forbidden" }));
    expect((await failure(cbGet("/getHotels"))).code).toBe("SCOPE_MISSING");
  });

  it("returns a refusal in Cloudbeds' words on a write", async () => {
    queue(response(200, { success: false, message: "Room type not available for these dates" }));
    const err = await failure(cbPut("/putReservation", { reservationID: "R1" }));
    expect(err.code).toBe("PROVIDER_REFUSED");
    expect(err.message).toBe("Cloudbeds refused: Room type not available for these dates");
  });

  it("waits out Retry-After on 429 and retries, for writes too", async () => {
    const calls = queue(
      response(429, { message: "slow down" }, { "retry-after": "2" }),
      response(200, { success: true }),
    );
    await cbPost("/postReservationNote", { reservationID: "R1" });
    expect(calls).toHaveLength(2);
    expect(waits).toEqual([2000]);
  });

  it("reports RATE_LIMITED when 429 persists", async () => {
    const limited = () => response(429, {}, { "retry-after": "1" });
    const calls = queue(limited(), limited(), limited(), limited());
    const err = await failure(cbGet("/getHotels"));
    expect(err.code).toBe("RATE_LIMITED");
    expect(err.retryable).toBe(true);
    expect(calls).toHaveLength(4);
  });

  it("retries a GET on 5xx", async () => {
    const calls = queue(response(502, "bad gateway"), response(200, { success: true, data: 1 }));
    expect(await cbGet("/getHotels")).toEqual({ success: true, data: 1 });
    expect(calls).toHaveLength(2);
  });

  it("never retries a write on 5xx and says the outcome is unknown", async () => {
    const calls = queue(response(500, { message: "oops" }));
    const err = await failure(cbPut("/putReservation", { reservationID: "R1" }));
    expect(err.code).toBe("OUTCOME_UNKNOWN");
    expect(calls).toHaveLength(1);
  });

  it("never retries a write after a network error", async () => {
    const calls = queue(new Error("socket hang up"));
    const err = await failure(cbPut("/putReservation", { reservationID: "R1" }));
    expect(err.code).toBe("OUTCOME_UNKNOWN");
    expect(calls).toHaveLength(1);
  });

  it("refuses to run without credentials", async () => {
    delete process.env.CLOUDBEDS_ACCESS_TOKEN;
    expect((await failure(cbGet("/getHotels"))).code).toBe("INTERNAL");
  });
});
