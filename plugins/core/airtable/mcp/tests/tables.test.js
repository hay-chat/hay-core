import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch, AS_STAFF, asVerified } = require("./harness");
const { setEnv, airtableRoutes } = require("./fixtures");
const { parseTableRef, resetCaches } = require("../lib/tables");
const { setTiming } = require("../lib/client");
const { registerTableTools } = require("../tools/tables");

let server;
beforeEach(() => {
  setEnv();
  resetCaches();
  setTiming({ minIntervalMs: 0, backoffMs: 1 });
  server = createFakeServer();
  registerTableTools(server);
});

describe("parseTableRef", () => {
  it.each([
    ["https://airtable.com/appAbc123/tblDef456/viwX?blocks=hide", { base: "appAbc123", table: "tblDef456" }],
    ["appAbc123/tblDef456", { base: "appAbc123", table: "tblDef456" }],
    ["Shop / Orders", { base: "Shop", table: "Orders" }],
    ["Shop > Orders / 2026", { base: "Shop", table: "Orders / 2026" }],
    ["Orders", { base: null, table: "Orders" }],
  ])("%s", (raw, expected) => {
    expect(parseTableRef(raw)).toMatchObject(expected);
  });
});

describe("airtable_list_tables", () => {
  it("lists enabled tables with visible fields and which can change", async () => {
    mockFetch(airtableRoutes());
    const res = await server.call("airtable_list_tables", {}, asVerified("ana@example.com"));
    expect(res.isError).toBe(false);
    expect(res.data.tables.map((t) => [t.table, t.canChange])).toEqual([
      ["Orders", true],
      ["Products", false],
      ["Bookings", true],
    ]);
    const orders = res.data.tables[0];
    expect(orders.fields.map((f) => f.name)).not.toContain("Internal notes");
    expect(orders.fields.find((f) => f.name === "Status").options).toEqual(["Pending", "Shipped", "Cancelled"]);
    expect(orders.fields.find((f) => f.name === "Items").writable).toBeUndefined();
    expect(orders.customerRows).toContain("Email");
    expect(res.data.notEnabled).toBeUndefined();
    expect(res.data.summary).toBe(
      "Enabled tables: Orders (Shop) (can change), Products (Shop) (read only), Bookings (Shop) (can change).",
    );
  });

  it("shows staff the tables they could enable and settings problems", async () => {
    process.env.AIRTABLE_TABLES = "Shop / Orders; Shop / Refunds; Nope / Orders";
    mockFetch(airtableRoutes());
    const res = await server.call("airtable_list_tables", {}, AS_STAFF);
    expect(res.data.notEnabled).toEqual(["Shop / Products", "CRM / Contacts"]);
    expect(res.data.settingsProblems).toEqual([
      '"Shop / Refunds": no table with that name or id in the bases the token can see.',
      '"Nope / Orders": the token cannot see a base called "Nope". Add the base to the token.',
    ]);
  });

  it("warns staff when a writable table has no customer email field, and lists customer fields", async () => {
    process.env.AIRTABLE_OWNER_EMAIL_FIELD = "";
    process.env.AIRTABLE_CUSTOMER_FIELDS = "Guests, Date";
    mockFetch(airtableRoutes());
    const res = await server.call("airtable_list_tables", {}, AS_STAFF);
    expect(res.data.settingsWarnings).toHaveLength(1);
    expect(res.data.settingsWarnings[0]).toMatch(/^Orders \(Shop\), Bookings \(Shop\) can be changed/);
    const bookings = res.data.tables.find((t) => t.table === "Bookings");
    expect(bookings.customerMayChange).toEqual(["Guests", "Date"]);
    expect(res.data.tables.find((t) => t.table === "Products").customerMayChange).toBeUndefined();
  });

  it("does not warn when every writable table has the customer email field", async () => {
    mockFetch(airtableRoutes());
    const res = await server.call("airtable_list_tables", {}, AS_STAFF);
    expect(res.data.settingsWarnings).toBeUndefined();
  });

  it("maps a revoked token to AUTH_FAILED", async () => {
    mockFetch([{ path: "/v0/meta/bases", reply: () => ({ status: 401, body: { error: { type: "AUTHENTICATION_REQUIRED", message: "Authentication required" } } }) }]);
    const res = await server.call("airtable_list_tables");
    expect(res.error.code).toBe("AUTH_FAILED");
    expect(res.error.message).toContain("needs a new token");
  });

  it("maps a token without the base to SCOPE_MISSING", async () => {
    mockFetch([{ path: "/v0/meta/bases", reply: () => ({ status: 403, body: { error: { type: "INVALID_PERMISSIONS_OR_MODEL_NOT_FOUND", message: "x" } } }) }]);
    const res = await server.call("airtable_list_tables");
    expect(res.error.code).toBe("SCOPE_MISSING");
    expect(res.error.message).toContain("schema.bases:read");
  });
});
