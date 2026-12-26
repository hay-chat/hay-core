/**
 * Customers see and change only their own bookings. Boots the real server
 * (stdio swapped for an in-memory transport) against a stubbed Cal.com.
 */
import { createRequire } from "node:module";
import { describe, it, expect, beforeAll, beforeEach } from "vitest";

const require = createRequire(import.meta.url);
const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = require("@modelcontextprotocol/sdk/inMemory.js");
const { CUSTOMER_META_KEY } = require("@hay/plugin-sdk/identity");

const verified = (email) => ({
  trust: "verified",
  source: "webchat_signature",
  externalId: "ext-1",
  email,
  phone: null,
});
const A = verified("a@x.com");
const PHONE_ONLY = { ...verified(null), phone: "+5511999999999" };
const ANONYMOUS = { trust: "none" };
const STAFF = { trust: "staff" };

const booking = (uid, email) => ({ uid, attendees: [{ email }] });

let client;
let calls;
let routes;

beforeAll(async () => {
  process.env.CALCOM_API_KEY = "test-key";
  global.fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    const call = {
      method: init.method || "GET",
      url,
      body: init.body ? JSON.parse(init.body) : undefined,
    };
    calls.push(call);
    const data = routes[url.pathname] ?? {};
    return new Response(JSON.stringify({ status: "success", data }), { status: 200 });
  };
  const connect = McpServer.prototype.connect;
  let booted;
  McpServer.prototype.connect = async function () {
    booted = this; // the server index.js builds; skip its stdio transport
  };
  try {
    require("../index.js");
  } finally {
    McpServer.prototype.connect = connect;
  }
  await Promise.resolve();
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await booted.connect(serverSide);
  client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(clientSide);
});

beforeEach(() => {
  calls = [];
  routes = {};
});

async function call(name, args, identity) {
  const res = await client.callTool({
    name,
    arguments: args,
    _meta: { [CUSTOMER_META_KEY]: identity },
  });
  return { isError: Boolean(res.isError), text: res.content[0].text };
}

const posts = () => calls.filter((c) => c.method === "POST");

describe("listing bookings", () => {
  it("refuses another attendee's email", async () => {
    const res = await call("list_bookings", { attendeeEmail: "b@x.com" }, A);
    expect(res.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it("searches and returns only the verified customer's bookings", async () => {
    routes["/v2/bookings"] = [booking("mine", "a@x.com"), booking("theirs", "b@x.com")];
    const res = await call("list_bookings", {}, A);
    expect(calls[0].url.searchParams.get("attendeeEmail")).toBe("a@x.com");
    expect(res.text).toContain("mine");
    expect(res.text).not.toContain("theirs");
  });

  it("refuses an unverified caller", async () => {
    const res = await call("list_bookings", {}, ANONYMOUS);
    expect(res.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it("lets the team list everything", async () => {
    routes["/v2/bookings"] = [booking("mine", "a@x.com"), booking("theirs", "b@x.com")];
    const res = await call("list_bookings", {}, STAFF);
    expect(calls[0].url.searchParams.has("attendeeEmail")).toBe(false);
    expect(res.text).toContain("theirs");
  });
});

describe("one booking", () => {
  it("is not shown to someone who is not an attendee", async () => {
    routes["/v2/bookings/u1"] = booking("u1", "b@x.com");
    const res = await call("get_booking", { bookingUid: "u1" }, A);
    expect(res.isError).toBe(true);
    expect(res.text).not.toContain("b@x.com");
  });

  it("is refused when Cal.com lists no attendees", async () => {
    routes["/v2/bookings/u1"] = { uid: "u1" };
    const res = await call("get_booking", { bookingUid: "u1" }, A);
    expect(res.isError).toBe(true);
  });

  it("accepts only a plain booking uid", async () => {
    for (const bookingUid of ["../webhooks", "abc/cancel?x="]) {
      const read = await call("get_booking", { bookingUid }, STAFF);
      const moved = await call(
        "reschedule_booking",
        { bookingUid, start: "2030-01-01T00:00:00Z" },
        STAFF,
      );
      expect(read.isError && moved.isError).toBe(true);
    }
    expect(calls).toHaveLength(0);
  });

  it("is changed only by an attendee or the team", async () => {
    routes["/v2/bookings/u1"] = booking("u1", "b@x.com");
    const start = "2030-01-01T00:00:00Z";
    for (const identity of [ANONYMOUS, A]) {
      expect((await call("cancel_booking", { bookingUid: "u1" }, identity)).isError).toBe(true);
      expect(
        (await call("reschedule_booking", { bookingUid: "u1", start }, identity)).isError,
      ).toBe(true);
    }
    expect(posts()).toHaveLength(0);

    await call("cancel_booking", { bookingUid: "u1" }, verified("b@x.com"));
    await call("reschedule_booking", { bookingUid: "u1", start }, STAFF);
    expect(posts().map((c) => c.url.pathname)).toEqual([
      "/v2/bookings/u1/cancel",
      "/v2/bookings/u1/reschedule",
    ]);
  });
});

describe("account", () => {
  it("gives a customer only the username and time zone", async () => {
    routes["/v2/me"] = { username: "shop", timeZone: "UTC", email: "owner@shop.example" };
    const res = await call("get_me", {}, A);
    expect(JSON.parse(res.text)).toEqual({ username: "shop", timeZone: "UTC" });
    expect((await call("get_me", {}, STAFF)).text).toContain("owner@shop.example");
  });
});

describe("booking", () => {
  const input = (attendeeEmail) => ({
    eventTypeId: 1,
    start: "2030-01-01T00:00:00Z",
    attendeeName: "Ana",
    attendeeEmail,
    attendeeTimeZone: "UTC",
    guests: ["g@x.com"],
    metadata: { k: "v" },
    location: { type: "link" },
  });

  it("is made only for the verified customer's own email", async () => {
    const res = await call("create_booking", input("b@x.com"), A);
    expect(res.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it("is capped per email and drops team-only fields", async () => {
    for (let i = 0; i < 3; i++) {
      expect((await call("create_booking", input("cap@x.com"), ANONYMOUS)).isError).toBe(false);
    }
    const fourth = await call("create_booking", input("cap@x.com"), ANONYMOUS);
    expect(fourth.text).toContain("BOOKING_LIMIT");
    expect(posts()).toHaveLength(3);
    for (const { body } of posts()) {
      expect(body).not.toHaveProperty("guests");
      expect(body).not.toHaveProperty("metadata");
      expect(body).not.toHaveProperty("location");
    }
  });

  it("is capped in total for a verified caller booking for other addresses", async () => {
    let last;
    for (let i = 0; i < 31; i++) {
      last = await call("create_booking", input(`other${i}@x.com`), PHONE_ONLY);
    }
    expect(last.text).toContain("BOOKING_LIMIT");
  });

  it("keeps the team's fields", async () => {
    await call("create_booking", input("b@x.com"), STAFF);
    expect(posts()[0].body).toMatchObject({ guests: ["g@x.com"], metadata: { k: "v" } });
  });
});
