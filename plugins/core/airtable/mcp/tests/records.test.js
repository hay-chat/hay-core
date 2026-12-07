import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch, AS_STAFF, ANONYMOUS, asVerified } = require("./harness");
const { setEnv, airtableRoutes, ORDERS, PRODUCTS, BOOKINGS, ORDER_ANA, ORDER_BOB } = require("./fixtures");
const { resetCaches } = require("../lib/tables");
const { setTiming } = require("../lib/client");
const { registerRecordTools } = require("../tools/records");

const AS_ANA = asVerified("Ana@Example.com");
const recordCalls = (calls) => calls.filter((c) => !c.path.startsWith("/v0/meta/"));
const writes = (calls) => calls.filter((c) => c.method !== "GET").map((c) => `${c.method} ${c.path}`);

const LAPTOP = {
  id: "recLaptop0000001",
  createdTime: "2026-10-01T00:00:00.000Z",
  fields: { Name: "Laptop Pro", Price: 1299, "In stock": true, "Internal notes": "margin 30%" },
};

let server;
beforeEach(() => {
  setEnv();
  resetCaches();
  setTiming({ minIntervalMs: 0, backoffMs: 1 });
  server = createFakeServer();
  registerRecordTools(server);
});

describe("airtable_find_records", () => {
  it("searches the main field of a shared table and hides hidden fields", async () => {
    const { calls } = mockFetch(airtableRoutes({ records: { [PRODUCTS.id]: [LAPTOP] } }));
    const res = await server.call("airtable_find_records", { table: "products", value: "laptop pro" }, ANONYMOUS);
    expect(res.isError).toBe(false);
    const [list] = recordCalls(calls);
    expect(list.path).toBe(`/v0/appShop000000001/${PRODUCTS.id}`);
    expect(list.query.get("filterByFormula")).toBe(
      'LOWER(TRIM({fldPrdName000001} & "")) = LOWER("laptop pro")',
    );
    expect(list.query.get("maxRecords")).toBe("6");
    expect(list.init.headers.Authorization).toBe("Bearer patTEST.secret");
    expect(res.data.records).toEqual([
      {
        id: "recLaptop0000001",
        label: "Laptop Pro",
        createdTime: "2026-10-01T00:00:00.000Z",
        fields: { Name: "Laptop Pro", Price: 1299, "In stock": true },
      },
    ]);
    expect(res.data.summary).toBe('Found 1 row(s) in Products (Shop) where Name is "laptop pro": Laptop Pro.');
  });

  it("sends an injection attempt as one escaped string literal", async () => {
    const { calls } = mockFetch(airtableRoutes({ records: { [PRODUCTS.id]: [] } }));
    const res = await server.call(
      "airtable_find_records",
      { table: "Products", field: "name", value: 'x" , TRUE(), "' },
      AS_STAFF,
    );
    expect(res.error.code).toBe("NOT_FOUND");
    expect(recordCalls(calls)[0].query.get("filterByFormula")).toBe(
      'LOWER(TRIM({fldPrdName000001} & "")) = LOWER("x\\" , TRUE(), \\"")',
    );
  });

  it("returns only the verified customer's rows on an owned table", async () => {
    // The stub ignores the formula, so Bob's row comes back too: the code must drop it.
    const { calls } = mockFetch(airtableRoutes({ records: { [ORDERS.id]: [ORDER_BOB, ORDER_ANA] } }));
    const res = await server.call(
      "airtable_find_records",
      { table: "orders", field: "status", value: "pending", match: "contains" },
      AS_ANA,
    );
    expect(res.data.records.map((r) => r.id)).toEqual(["recOrderAna00001"]);
    expect(res.data.records[0].fields["Internal notes"]).toBeUndefined();
    expect(recordCalls(calls)[0].query.get("filterByFormula")).toBe(
      'AND(FIND(LOWER("pending"), LOWER({fldOrdStatus0001} & "")) > 0, ' +
        'FIND(LOWER("Ana@Example.com"), LOWER({fldOrdEmail00001} & "")) > 0)',
    );
  });

  it("refuses an owned table to an unverified visitor without reading rows", async () => {
    const { calls } = mockFetch(airtableRoutes({ records: { [ORDERS.id]: [ORDER_ANA] } }));
    const res = await server.call("airtable_find_records", { table: "Orders", value: "1042" }, ANONYMOUS);
    expect(res.error.code).toBe("PRECONDITION");
    expect(res.error.message).toContain("not verified");
    expect(recordCalls(calls)).toEqual([]);
  });

  it("lets staff see any row of an owned table", async () => {
    mockFetch(airtableRoutes({ records: { [ORDERS.id]: [ORDER_BOB] } }));
    const res = await server.call("airtable_find_records", { table: "Orders", value: "1043" }, AS_STAFF);
    expect(res.data.records[0].label).toBe("1043");
  });

  it("says what to try when nothing matches", async () => {
    mockFetch(airtableRoutes());
    const res = await server.call("airtable_find_records", { table: "Orders", value: "9999" }, AS_ANA);
    expect(res.error.code).toBe("NOT_FOUND");
    expect(res.error.message).toBe(
      'No row in Orders (Shop) where Order number is "9999" for this customer. Check the value with ' +
        'the customer, or search again with match: "contains".',
    );
  });

  it("rereads a row by id, and refuses another customer's row", async () => {
    mockFetch(airtableRoutes({ records: { [ORDERS.id]: [ORDER_ANA, ORDER_BOB] } }));
    const mine = await server.call("airtable_find_records", { table: "Orders", record_id: "recOrderAna00001" }, AS_ANA);
    expect(mine.data.summary).toBe("Row 1042 in Orders (Shop).");
    const theirs = await server.call("airtable_find_records", { table: "Orders", record_id: "recOrderBob00001" }, AS_ANA);
    expect(theirs.error.code).toBe("PRECONDITION");
    const missing = await server.call("airtable_find_records", { table: "Orders", record_id: "recMissing000001" }, AS_ANA);
    expect(missing.error.code).toBe("NOT_FOUND");
    const bogus = await server.call("airtable_find_records", { table: "Orders", record_id: "1042" }, AS_ANA);
    expect(bogus.error.code).toBe("BAD_INPUT");
  });

  it("refuses a table that is not enabled and a hidden field", async () => {
    const { calls } = mockFetch(airtableRoutes());
    const off = await server.call("airtable_find_records", { table: "Contacts", value: "x" });
    expect(off.error.code).toBe("PRECONDITION");
    expect(off.error.message).toContain("Enabled tables: Orders (Shop), Products (Shop), Bookings (Shop)");
    const hidden = await server.call("airtable_find_records", { table: "Products", field: "Internal notes", value: "x" });
    expect(hidden.error.code).toBe("PRECONDITION");
    expect(recordCalls(calls)).toEqual([]);
  });

  it("asks which table when none is given and several are enabled", async () => {
    mockFetch(airtableRoutes());
    const res = await server.call("airtable_find_records", { value: "x" });
    expect(res.error.code).toBe("BAD_INPUT");
    expect(res.error.details.tables).toHaveLength(3);
  });

  it("maps a 429 to RATE_LIMITED without retrying", async () => {
    const routes = airtableRoutes();
    routes.unshift({
      path: `/v0/appShop000000001/${PRODUCTS.id}`,
      reply: () => ({ status: 429, body: { error: { type: "RATE_LIMIT_REACHED", message: "Rate limit exceeded." } } }),
    });
    const { calls } = mockFetch(routes);
    const res = await server.call("airtable_find_records", { table: "Products", value: "x" });
    expect(res.error).toMatchObject({ code: "RATE_LIMITED", retryable: true });
    expect(res.error.message).toContain("30 seconds");
    expect(recordCalls(calls)).toHaveLength(1);
  });

  it("retries a 503 on a read, then succeeds", async () => {
    let n = 0;
    const routes = airtableRoutes();
    routes.unshift({
      path: `/v0/appShop000000001/${PRODUCTS.id}`,
      reply: () => (++n === 1 ? { status: 503, body: { error: { type: "RETRIABLE_ERROR" } } } : { records: [LAPTOP] }),
    });
    const { calls } = mockFetch(routes);
    const res = await server.call("airtable_find_records", { table: "Products", value: "laptop pro" });
    expect(res.isError).toBe(false);
    expect(recordCalls(calls)).toHaveLength(2);
  });

  it("relays Airtable's message for an invalid formula (422)", async () => {
    const routes = airtableRoutes();
    routes.unshift({
      path: `/v0/appShop000000001/${PRODUCTS.id}`,
      reply: () => ({ status: 422, body: { error: { type: "INVALID_FILTER_BY_FORMULA", message: "The formula is invalid" } } }),
    });
    mockFetch(routes);
    const res = await server.call("airtable_find_records", { table: "Products", value: "x" });
    expect(res.error.code).toBe("BAD_INPUT");
    expect(res.error.message).toBe("Airtable refused: The formula is invalid INVALID_FILTER_BY_FORMULA");
  });
});

describe("airtable_create_record", () => {
  it("adds a row with normalised values and the verified customer's email", async () => {
    const created = [];
    const { calls } = mockFetch(airtableRoutes({ created }));
    const res = await server.call(
      "airtable_create_record",
      {
        table: "bookings",
        fields: { name: "Ana Silva", guests: "4", date: "2026-12-24", type: "terrace", vip: "yes" },
      },
      AS_ANA,
    );
    expect(res.isError).toBe(false);
    expect(writes(calls)).toEqual([`POST /v0/appShop000000001/${BOOKINGS.id}`]);
    expect(created[0]).toEqual({
      fields: {
        Name: "Ana Silva",
        Guests: 4,
        Date: "2026-12-24",
        Type: "Terrace",
        VIP: true,
        Email: "Ana@Example.com",
      },
      typecast: false,
    });
    expect(res.data.summary).toBe("Added Ana Silva to Bookings (Shop).");
  });

  it("refuses a table the business did not mark writable", async () => {
    const { calls } = mockFetch(airtableRoutes());
    const res = await server.call("airtable_create_record", { table: "Products", fields: { Name: "X" } });
    expect(res.error.code).toBe("PRECONDITION");
    expect(res.error.message).toContain("read-only");
    expect(writes(calls)).toEqual([]);
  });

  it.each([
    [{ Name: "A", Reference: 5 }, /calculated by Airtable/],
    [{ Name: "A", Type: "Rooftop" }, /Options: Table, Terrace/],
    [{ Name: "A", Guests: "many" }, /not a number/],
    [{ Name: "A", Colour: "red" }, /no field "Colour"/],
    [{ Name: "A", "Assigned to": "Bob" }, /cannot write singleCollaborator/],
    [{ Name: "A", Date: "someday" }, /not a date/],
  ])("refuses %j before writing", async (fields, message) => {
    const { calls } = mockFetch(airtableRoutes());
    const res = await server.call("airtable_create_record", { table: "Bookings", fields });
    expect(res.error.code).toBe("BAD_INPUT");
    expect(res.error.message).toMatch(message);
    expect(writes(calls)).toEqual([]);
  });

  it("refuses a hidden field and someone else's email for a verified customer", async () => {
    const { calls } = mockFetch(airtableRoutes());
    const hidden = await server.call("airtable_create_record", { table: "Orders", fields: { "Internal notes": "x" } });
    expect(hidden.error.code).toBe("PRECONDITION");
    const other = await server.call(
      "airtable_create_record",
      { table: "Bookings", fields: { Name: "A", Email: "bob@example.com" } },
      AS_ANA,
    );
    expect(other.error.code).toBe("PRECONDITION");
    expect(writes(calls)).toEqual([]);
  });

  it.each([
    ["an unverified visitor", ANONYMOUS],
    ["a verified customer without an email", asVerified(null)],
  ])("refuses an owner email typed by %s on an owned table", async (_, who) => {
    const { calls } = mockFetch(airtableRoutes());
    const res = await server.call(
      "airtable_create_record",
      { table: "Bookings", fields: { Name: "A", Email: "ana@example.com" } },
      who,
    );
    expect(res.error.code).toBe("PRECONDITION");
    expect(res.error.message).toMatch(/verified by email/);
    expect(writes(calls)).toEqual([]);
  });

  it("lets an unverified visitor add a row without the owner email, and staff name any owner", async () => {
    const created = [];
    mockFetch(airtableRoutes({ created }));
    const anon = await server.call("airtable_create_record", { table: "Bookings", fields: { Name: "A" } }, ANONYMOUS);
    expect(anon.isError).toBe(false);
    const staff = await server.call(
      "airtable_create_record",
      { table: "Bookings", fields: { Name: "B", Email: "bob@example.com" } },
      AS_STAFF,
    );
    expect(staff.isError).toBe(false);
    expect(created.map((c) => c.fields.Email)).toEqual([undefined, "bob@example.com"]);
  });

  it("never replays a create that may have gone through", async () => {
    const routes = airtableRoutes();
    routes.unshift({
      method: "POST",
      path: `/v0/appShop000000001/${BOOKINGS.id}`,
      reply: () => {
        throw new TypeError("fetch failed");
      },
    });
    const { calls } = mockFetch(routes);
    const res = await server.call("airtable_create_record", { table: "Bookings", fields: { Name: "A" } });
    expect(res.error.code).toBe("OUTCOME_UNKNOWN");
    expect(res.error.message).toContain("airtable_find_records");
    expect(writes(calls)).toHaveLength(1);
  });

  it("treats a 500 on create as OUTCOME_UNKNOWN", async () => {
    const routes = airtableRoutes();
    routes.unshift({ method: "POST", path: `/v0/appShop000000001/${BOOKINGS.id}`, reply: () => ({ status: 500, body: {} }) });
    const { calls } = mockFetch(routes);
    const res = await server.call("airtable_create_record", { table: "Bookings", fields: { Name: "A" } });
    expect(res.error.code).toBe("OUTCOME_UNKNOWN");
    expect(writes(calls)).toHaveLength(1);
  });
});

describe("airtable_update_record", () => {
  beforeEach(() => {
    process.env.AIRTABLE_CUSTOMER_FIELDS = "Status, Total";
  });

  it("refuses every customer change when no field is allowed for customers, but not staff's", async () => {
    process.env.AIRTABLE_CUSTOMER_FIELDS = "";
    const patched = [];
    const { calls } = mockFetch(airtableRoutes({ records: { [ORDERS.id]: [ORDER_ANA] }, patched }));
    const res = await server.call(
      "airtable_update_record",
      { table: "Orders", record_id: "recOrderAna00001", fields: { Status: "Cancelled" } },
      AS_ANA,
    );
    expect(res.error.code).toBe("PRECONDITION");
    expect(res.error.message).toMatch(/has not listed any field customers may change/);
    expect(writes(calls)).toEqual([]);
    const staff = await server.call(
      "airtable_update_record",
      { table: "Orders", record_id: "recOrderAna00001", fields: { Status: "Cancelled" } },
      AS_STAFF,
    );
    expect(staff.isError).toBe(false);
  });

  it("refuses a field outside the customer list on the customer's own row", async () => {
    process.env.AIRTABLE_CUSTOMER_FIELDS = "Total";
    const { calls } = mockFetch(airtableRoutes({ records: { [ORDERS.id]: [ORDER_ANA] } }));
    const res = await server.call(
      "airtable_update_record",
      { table: "Orders", record_id: "recOrderAna00001", fields: { Status: "Shipped", Total: 1 } },
      AS_ANA,
    );
    expect(res.error.code).toBe("PRECONDITION");
    expect(res.error.details.refused).toEqual(["Status"]);
    expect(res.error.message).toMatch(/Fields they may change: Total/);
    expect(writes(calls)).toEqual([]);
  });

  it("refuses an unverified visitor's change to any row of a table without an owner field", async () => {
    process.env.AIRTABLE_OWNER_EMAIL_FIELD = "";
    process.env.AIRTABLE_CUSTOMER_FIELDS = "Guests";
    const { calls } = mockFetch(airtableRoutes({ records: { [BOOKINGS.id]: [] } }));
    const res = await server.call(
      "airtable_update_record",
      { table: "Bookings", record_id: "recBooking000001", fields: { VIP: true } },
      ANONYMOUS,
    );
    expect(res.error.code).toBe("PRECONDITION");
    expect(writes(calls)).toEqual([]);
  });

  it("finds the customer's row by value, patches only the given fields, returns before/after", async () => {
    const patched = [];
    const { calls } = mockFetch(airtableRoutes({ records: { [ORDERS.id]: [ORDER_ANA] }, patched }));
    const res = await server.call(
      "airtable_update_record",
      { table: "Orders", find_value: "1042", fields: { status: "cancelled", total: null } },
      AS_ANA,
    );
    expect(res.isError).toBe(false);
    expect(writes(calls)).toEqual([`PATCH /v0/appShop000000001/${ORDERS.id}/recOrderAna00001`]);
    expect(patched[0].body).toEqual({ fields: { Status: "Cancelled", Total: null }, typecast: false });
    expect(res.data.before).toEqual({ Status: "Pending", Total: 38 });
    expect(res.data.after).toEqual({ Status: "Cancelled", Total: null });
    expect(res.data.summary).toBe("Updated Status, Total on 1042 in Orders (Shop).");
  });

  it("asks which row when the value matches several", async () => {
    const dup = { ...ORDER_BOB, fields: { ...ORDER_BOB.fields, "Order number": "1042" } };
    const { calls } = mockFetch(airtableRoutes({ records: { [ORDERS.id]: [ORDER_ANA, dup] } }));
    const res = await server.call(
      "airtable_update_record",
      { table: "Orders", find_value: "1042", fields: { Status: "Shipped" } },
      AS_STAFF,
    );
    expect(res.error.code).toBe("BAD_INPUT");
    expect(res.error.details.matches.map((m) => m.id)).toEqual(["recOrderAna00001", "recOrderBob00001"]);
    expect(writes(calls)).toEqual([]);
  });

  it("refuses another customer's row, and moving a row to another email", async () => {
    const { calls } = mockFetch(airtableRoutes({ records: { [ORDERS.id]: [ORDER_ANA, ORDER_BOB] } }));
    const theirs = await server.call(
      "airtable_update_record",
      { table: "Orders", record_id: "recOrderBob00001", fields: { Status: "Cancelled" } },
      AS_ANA,
    );
    expect(theirs.error.code).toBe("PRECONDITION");
    const steal = await server.call(
      "airtable_update_record",
      { table: "Orders", record_id: "recOrderAna00001", fields: { Email: "eve@example.com" } },
      AS_ANA,
    );
    expect(steal.error.code).toBe("PRECONDITION");
    expect(writes(calls)).toEqual([]);
  });

  it("refuses a read-only table and a missing row", async () => {
    const { calls } = mockFetch(airtableRoutes({ records: { [PRODUCTS.id]: [LAPTOP] } }));
    const ro = await server.call("airtable_update_record", { table: "Products", record_id: "recLaptop0000001", fields: { Price: 1 } });
    expect(ro.error.code).toBe("PRECONDITION");
    const missing = await server.call(
      "airtable_update_record",
      { table: "Bookings", find_value: "Nobody", fields: { Guests: 2 } },
    );
    expect(missing.error.code).toBe("NOT_FOUND");
    expect(writes(calls)).toEqual([]);
  });
});
