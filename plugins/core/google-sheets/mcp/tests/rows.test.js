import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch, AS_STAFF, ANONYMOUS, asVerified } = require("./harness");
const { setEnv, sheetsRoutes, ROOT } = require("./fixtures");
const { resetCaches } = require("../lib/sheet");
const { setTiming } = require("../lib/client");
const { registerRowTools } = require("../tools/rows");
const { resetAppendLimit, VERIFIED_MAX, UNVERIFIED_MAX, WINDOW_MS, takeAppendSlot } = require("../lib/append-limit");

const AS_ANA = asVerified("ANA@example.com");
const writes = (calls) => calls.filter((c) => c.method !== "GET");

let server;
beforeEach(() => {
  setEnv();
  resetCaches();
  resetAppendLimit();
  setTiming({ backoffMs: 1 });
  server = createFakeServer();
  registerRowTools(server);
});

describe("google_sheets_find_rows", () => {
  it("searches the first column of a shared tab for anyone", async () => {
    const { calls } = mockFetch(sheetsRoutes());
    const res = await server.call("google_sheets_find_rows", { tab: "prices", value: "blue SHIRT" }, ANONYMOUS);
    expect(res.isError).toBe(false);
    expect(res.data.rows).toEqual([{ row: 2, label: "Blue shirt", values: { Product: "Blue shirt", Price: "49.90" } }]);
    const read = calls.find((c) => c.path.startsWith(`${ROOT}/values/`));
    expect(read.path).toBe(`${ROOT}/values/'Prices'!1:5001`);
    expect(read.init.headers.Authorization).toBe("Bearer ya29.test");
  });

  it("returns only the verified customer's rows and never hidden columns", async () => {
    mockFetch(sheetsRoutes());
    const res = await server.call("google_sheets_find_rows", { tab: "Orders", column: "status", value: "pending" }, AS_ANA);
    expect(res.data.rows.map((r) => r.row)).toEqual([5]);
    expect(res.data.rows[0].values.Cost).toBeUndefined();
  });

  it("answers NOT_FOUND for another customer's order, as for a missing one", async () => {
    mockFetch(sheetsRoutes());
    const other = await server.call("google_sheets_find_rows", { tab: "Orders", value: "1043" }, AS_ANA);
    const missing = await server.call("google_sheets_find_rows", { tab: "Orders", value: "9999" }, AS_ANA);
    expect(other.error.code).toBe("NOT_FOUND");
    expect(other.error.message.replace("1043", "X")).toBe(missing.error.message.replace("9999", "X"));
    const byRow = await server.call("google_sheets_find_rows", { tab: "Orders", row: 3 }, AS_ANA);
    expect(byRow.error.code).toBe("NOT_FOUND");
  });

  it("lists all the customer's rows when no value is given", async () => {
    mockFetch(sheetsRoutes());
    const res = await server.call("google_sheets_find_rows", { tab: "Orders" }, AS_ANA);
    expect(res.data.rows.map((r) => r.label)).toEqual(["1042", "1044"]);
  });

  it("refuses an unverified caller on a customers' tab", async () => {
    mockFetch(sheetsRoutes());
    const res = await server.call("google_sheets_find_rows", { tab: "Orders", value: "1042" }, ANONYMOUS);
    expect(res.error.code).toBe("PRECONDITION");
  });

  it("lets staff see every row", async () => {
    mockFetch(sheetsRoutes());
    const res = await server.call("google_sheets_find_rows", { tab: "Orders", value: "1043" }, AS_STAFF);
    expect(res.data.rows[0].values.Email).toBe("bob@example.com");
  });

  it("refuses a hidden column, a tab not enabled and an ambiguous tab-less call", async () => {
    mockFetch(sheetsRoutes());
    expect((await server.call("google_sheets_find_rows", { tab: "Orders", column: "cost", value: "10" })).error.code).toBe("PRECONDITION");
    expect((await server.call("google_sheets_find_rows", { tab: "Internal", value: "x" })).error.code).toBe("PRECONDITION");
    expect((await server.call("google_sheets_find_rows", { value: "x" })).error.code).toBe("BAD_INPUT");
  });

  it("maps Google errors to tool error codes", async () => {
    mockFetch([{ path: ROOT, reply: () => ({ status: 401, body: { error: { code: 401, message: "Invalid Credentials" } } }) }]);
    expect((await server.call("google_sheets_find_rows", { tab: "Orders", value: "1" })).error.code).toBe("AUTH_FAILED");
    resetCaches();
    mockFetch([{ path: ROOT, reply: () => ({ status: 429, body: { error: { code: 429, message: "Quota exceeded" } } }) }]);
    const limited = await server.call("google_sheets_find_rows", { tab: "Orders", value: "1" });
    expect(limited.error.code).toBe("RATE_LIMITED");
    expect(limited.error.retryable).toBe(true);
    resetCaches();
    mockFetch([]);
    expect((await server.call("google_sheets_find_rows", { tab: "Orders", value: "1" })).error.code).toBe("NOT_FOUND");
  });

  it("retries a read after a 5xx", async () => {
    let failures = 1;
    const routes = sheetsRoutes();
    const meta = routes[0].reply;
    routes[0].reply = (ctx) => (failures-- > 0 ? { status: 503, body: {} } : meta(ctx));
    const { calls } = mockFetch(routes);
    const res = await server.call("google_sheets_find_rows", { tab: "Prices", value: "red shirt" }, ANONYMOUS);
    expect(res.isError).toBe(false);
    expect(calls.filter((c) => c.path === ROOT)).toHaveLength(2);
  });
});

describe("google_sheets_append_row", () => {
  it("fills the verified email and the date, and writes formulas as text", async () => {
    const { calls } = mockFetch(sheetsRoutes());
    const res = await server.call(
      "google_sheets_append_row",
      {
        values: {
          name: "=HYPERLINK(\"http://evil\",\"x\")",
          Request: "+1 return",
          Details: "@SUM(A1)",
        },
      },
      AS_ANA,
    );
    expect(res.isError).toBe(false);
    const [post] = writes(calls);
    expect(post.path).toBe(`${ROOT}/values/'Requests'!A:E:append`);
    expect(post.query.get("valueInputOption")).toBe("USER_ENTERED");
    expect(post.query.get("insertDataOption")).toBe("INSERT_ROWS");
    const [date, email, name, request, details] = post.body.values[0];
    expect(date).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
    expect(email).toBe("ANA@example.com");
    expect([name, request, details]).toEqual(["'=HYPERLINK(\"http://evil\",\"x\")", "'+1 return", "'@SUM(A1)"]);
    expect(res.data.summary).toBe("Added a row to Requests (row 2).");
  });

  it("refuses another email from a verified customer before writing", async () => {
    const { calls } = mockFetch(sheetsRoutes());
    const res = await server.call("google_sheets_append_row", { values: { Email: "bob@example.com", Name: "Ana" } }, AS_ANA);
    expect(res.error.code).toBe("PRECONDITION");
    expect(writes(calls)).toEqual([]);
  });

  it("marks the email of an unverified caller as not verified", async () => {
    const { calls } = mockFetch(sheetsRoutes());
    const res = await server.call("google_sheets_append_row", { values: { Email: "ana@example.com", Request: "Callback" } }, ANONYMOUS);
    expect(res.isError).toBe(false);
    expect(writes(calls)[0].body.values[0][1]).toBe("ana@example.com (identity not verified)");
  });

  it("keeps numbers typed and refuses unknown, hidden and not-allowed targets", async () => {
    const { calls } = mockFetch(sheetsRoutes());
    await server.call("google_sheets_append_row", { values: { Name: "Ana", Details: -5 } }, AS_STAFF);
    expect(writes(calls)[0].body.values[0][4]).toBe(-5);
    expect((await server.call("google_sheets_append_row", { values: { Colour: "red" } })).error.code).toBe("BAD_INPUT");
    expect((await server.call("google_sheets_append_row", { values: { Cost: "1" } })).error.code).toBe("PRECONDITION");
    expect((await server.call("google_sheets_append_row", { tab: "Prices", values: { Product: "x" } })).error.code).toBe("PRECONDITION");
    expect(writes(calls)).toHaveLength(1);
  });

  it("caps how many rows customer conversations can add, staff excepted", async () => {
    const { calls } = mockFetch(sheetsRoutes());
    const add = (who) => server.call("google_sheets_append_row", { values: { Request: "Callback" } }, who);
    for (let i = 0; i < UNVERIFIED_MAX; i += 1) expect((await add(ANONYMOUS)).isError).toBe(false);
    const flooded = await add(ANONYMOUS);
    expect(flooded.error).toMatchObject({ code: "PRECONDITION", retryable: false });
    expect(flooded.error.details.reason).toBe("APPEND_LIMIT");
    expect(writes(calls)).toHaveLength(UNVERIFIED_MAX);

    // A verified customer has their own budget, and the team is never capped.
    for (let i = 0; i < VERIFIED_MAX; i += 1) expect((await add(AS_ANA)).isError).toBe(false);
    expect((await add(AS_ANA)).error.details.reason).toBe("APPEND_LIMIT");
    expect((await add(AS_STAFF)).isError).toBe(false);
    expect(writes(calls)).toHaveLength(UNVERIFIED_MAX + VERIFIED_MAX + 1);
  });

  it("does not use a slot for a call refused before writing, and frees slots after the window", async () => {
    mockFetch(sheetsRoutes());
    for (let i = 0; i < UNVERIFIED_MAX + 5; i += 1) {
      await server.call("google_sheets_append_row", { values: { Colour: "red" } }, ANONYMOUS);
    }
    expect((await server.call("google_sheets_append_row", { values: { Request: "x" } }, ANONYMOUS)).isError).toBe(false);

    resetAppendLimit();
    const start = 1_000_000;
    for (let i = 0; i < UNVERIFIED_MAX; i += 1) takeAppendSlot(ANONYMOUS, start);
    expect(() => takeAppendSlot(ANONYMOUS, start + 1)).toThrow(/Too many rows/);
    expect(() => takeAppendSlot(ANONYMOUS, start + WINDOW_MS)).not.toThrow();
  });

  it("does not replay an append that failed with a 5xx or a network error", async () => {
    const { calls } = mockFetch(sheetsRoutes({ append: () => ({ status: 500, body: {} }) }));
    const res = await server.call("google_sheets_append_row", { values: { Name: "Ana" } });
    expect(res.error.code).toBe("OUTCOME_UNKNOWN");
    expect(writes(calls)).toHaveLength(1);
    const net = mockFetch(sheetsRoutes({ append: () => { throw new Error("socket hang up"); } }));
    expect((await server.call("google_sheets_append_row", { values: { Name: "Ana" } })).error.code).toBe("OUTCOME_UNKNOWN");
    expect(writes(net.calls)).toHaveLength(1);
  });
});

describe("google_sheets_update_row", () => {
  it("changes an allowed column on the customer's own row", async () => {
    const { calls } = mockFetch(sheetsRoutes());
    const res = await server.call(
      "google_sheets_update_row",
      { tab: "Orders", find_column: "Order", find_value: "1042", values: { phone: "-11 98888", Notes: "=1+1" } },
      AS_ANA,
    );
    expect(res.isError).toBe(false);
    const [post] = writes(calls);
    expect(post.path).toBe(`${ROOT}/values:batchUpdate`);
    expect(post.body.valueInputOption).toBe("USER_ENTERED");
    expect(post.body.data).toEqual([
      { range: "'Orders'!D2", majorDimension: "ROWS", values: [["'-11 98888"]] },
      { range: "'Orders'!E2", majorDimension: "ROWS", values: [["'=1+1"]] },
    ]);
    expect(res.data.before).toEqual({ Phone: "+55 11 99999-0000", Notes: "" });
    expect(res.data.after).toEqual({ Phone: "-11 98888", Notes: "=1+1" });
  });

  it("refuses columns that are not listed, and the email column, before writing", async () => {
    const { calls } = mockFetch(sheetsRoutes());
    const status = await server.call("google_sheets_update_row", { tab: "Orders", row: 2, values: { Status: "Refunded" } }, AS_ANA);
    expect(status.error.code).toBe("PRECONDITION");
    const email = await server.call("google_sheets_update_row", { tab: "Orders", row: 2, values: { Email: "x@y.com" } }, AS_STAFF);
    expect(email.error.code).toBe("PRECONDITION");
    expect(writes(calls)).toEqual([]);
  });

  it("never changes another customer's row", async () => {
    const { calls } = mockFetch(sheetsRoutes());
    const byRow = await server.call("google_sheets_update_row", { tab: "Orders", row: 3, values: { Phone: "1" } }, AS_ANA);
    const byFind = await server.call("google_sheets_update_row", { tab: "Orders", find_value: "1043", values: { Phone: "1" } }, AS_ANA);
    expect(byRow.error.code).toBe("NOT_FOUND");
    expect(byFind.error.code).toBe("NOT_FOUND");
    expect(writes(calls)).toEqual([]);
  });

  it("refuses unverified callers, and customers on shared tabs", async () => {
    const { calls } = mockFetch(sheetsRoutes());
    const anon = await server.call("google_sheets_update_row", { tab: "Orders", row: 2, values: { Phone: "1" } }, ANONYMOUS);
    expect(anon.error.code).toBe("PRECONDITION");
    const shared = await server.call("google_sheets_update_row", { tab: "Prices", row: 2, values: { Price: "1" } }, AS_ANA);
    expect(shared.error.code).toBe("PRECONDITION");
    expect(writes(calls)).toEqual([]);
    const staff = await server.call("google_sheets_update_row", { tab: "Prices", find_value: "Red shirt", values: { Price: 55 } }, AS_STAFF);
    expect(staff.isError).toBe(false);
    expect(writes(calls)[0].body.data[0]).toEqual({ range: "'Prices'!B3", majorDimension: "ROWS", values: [[55]] });
  });

  it("asks which row when several match", async () => {
    const tabs = {
      Orders: [["Order", "Email", "Phone"], ["7", "a@x.com", ""], ["7", "b@x.com", ""]],
      Prices: [["Product"]],
      Requests: [["Date"]],
    };
    const { calls } = mockFetch(sheetsRoutes({ tabs }));
    const res = await server.call("google_sheets_update_row", { tab: "Orders", find_value: "7", values: { Phone: "1" } }, AS_STAFF);
    expect(res.error.code).toBe("BAD_INPUT");
    expect(res.error.details.matches.map((m) => m.row)).toEqual([2, 3]);
    expect(writes(calls)).toEqual([]);
  });
});
