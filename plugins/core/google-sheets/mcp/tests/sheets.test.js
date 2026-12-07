import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch, AS_STAFF, asVerified } = require("./harness");
const { setEnv, sheetsRoutes } = require("./fixtures");
const { resetCaches } = require("../lib/sheet");
const { registerSheetTools } = require("../tools/sheets");

let server;
beforeEach(() => {
  setEnv({ GOOGLE_SHEETS_TABS: "Orders\nPrices\nGhost" });
  resetCaches();
  server = createFakeServer();
  registerSheetTools(server);
});

describe("google_sheets_list_sheets", () => {
  it("shows a customer the enabled tabs and columns, without hidden or internal details", async () => {
    mockFetch(sheetsRoutes());
    const res = await server.call("google_sheets_list_sheets", {}, asVerified("ana@example.com"));
    const orders = res.data.tabs.find((t) => t.tab === "Orders");
    expect(orders.columns).toEqual(["Order", "Email", "Status", "Phone", "Notes"]);
    expect(orders.changeableColumns).toEqual(["Phone", "Notes"]);
    expect(orders.customerRows).toMatch(/Email/);
    expect(res.data.tabs.find((t) => t.tab === "Requests").canAddRows).toBe(true);
    expect(res.data.summary).toBe(
      "Enabled tabs: Orders (change rows), Prices (change rows), Requests (add rows).",
    );
    expect(res.data.spreadsheet).toBeUndefined();
    expect(res.data.notEnabled).toBeUndefined();
  });

  it("shows staff the link, the tabs not enabled and settings problems", async () => {
    mockFetch(sheetsRoutes());
    const res = await server.call("google_sheets_list_sheets", { tab: "orders" }, AS_STAFF);
    expect(res.data.tabs.map((t) => t.tab)).toEqual(["Orders"]);
    expect(res.data.spreadsheet.url).toMatch(/docs\.google\.com/);
    expect(res.data.notEnabled).toEqual(["Internal"]);
    expect(res.data.settingsProblems).toEqual(['The spreadsheet has no tab called "Ghost".']);
  });
});
