import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch, AS_STAFF, ANONYMOUS, asVerified } = require("./harness");
const { setEnv, mondayOps, ITEM_ANA, ITEM_BOB, ROADMAP_ITEM } = require("./fixtures");
const { resetCaches } = require("../lib/boards");
const { setTiming } = require("../lib/client");
const { registerItemTools, parseItemId, FIND_ITEMS, CREATE_ITEM } = require("../tools/items");

const AS_ANA = asVerified("Ana@Example.com");
const ops = (calls, name) => calls.filter((c) => c.op === name);
const writeOps = (calls) => calls.filter((c) => /^\s*mutation/.test(c.query)).map((c) => c.op);
const RATE_LIMITED = () => ({
  status: 429,
  body: { errors: [{ message: "Complexity budget exhausted", extensions: { code: "COMPLEXITY_BUDGET_EXHAUSTED", retry_in_seconds: 30 } }] },
});
const UNAUTHORIZED = () => ({ status: 401, body: { errors: [{ message: "Not Authenticated" }] } });

let server;
beforeEach(() => {
  setEnv();
  resetCaches();
  setTiming({ maxWaitMs: 5, backoffMs: 1 });
  server = createFakeServer();
  registerItemTools(server);
});

describe("parseItemId", () => {
  it("accepts ids, #ids and item links", () => {
    expect(parseItemId(" 501 ")).toBe("501");
    expect(parseItemId("#501")).toBe("501");
    expect(parseItemId("https://acme.monday.com/boards/1001/pulses/501")).toBe("501");
    expect(parseItemId("501 or 1=1")).toBeNull();
  });
});

describe("monday_find_items", () => {
  it("searches a shared board by the item name and returns visible columns", async () => {
    const { calls } = mockFetch(mondayOps({ found: [ROADMAP_ITEM] }));
    const res = await server.call("monday_find_items", { board: "roadmap", value: "dark mode" }, ANONYMOUS);
    expect(res.isError).toBe(false);
    const [find] = ops(calls, "FindItems");
    expect(find.query).toBe(FIND_ITEMS);
    expect(find.variables).toEqual({
      boardId: "2002",
      limit: 5,
      columns: [{ column_id: "name", column_values: ["dark mode"] }],
    });
    expect(find.headers.Authorization).toBe("tok_test");
    expect(res.data.items).toEqual([
      {
        id: "601",
        name: "Dark mode",
        board: "Product roadmap (Product)",
        group: "This quarter",
        columns: { Stage: "Planned", "Feature area": "Web app" },
        updatedAt: "2026-11-02T10:00:00Z",
        url: "https://acme.monday.com/boards/2002/pulses/601",
      },
    ]);
    expect(res.data.summary).toBe('Found 1 item(s) on Product roadmap (Product) where Name is "dark mode": Dark mode.');
  });

  it("sends an injection attempt only as a variable, never inside the query", async () => {
    const { calls } = mockFetch(mondayOps({ found: [] }));
    const evil = '1042"]) { id } } mutation { delete_board(board_id: 1001) { id } } #';
    const res = await server.call(
      "monday_find_items",
      { board: "Support requests", column: "order number", value: evil },
      AS_STAFF,
    );
    expect(res.error.code).toBe("NOT_FOUND");
    const [find] = ops(calls, "FindItems");
    expect(find.query).toBe(FIND_ITEMS);
    expect(find.query).not.toContain("delete_board");
    expect(find.variables.columns).toEqual([{ column_id: "text_order", column_values: [evil] }]);
    expect(writeOps(calls)).toEqual([]);
  });

  it("limits a verified customer to their own items on a customer board", async () => {
    // The stub ignores the filter, so Bob's item comes back too: the code must drop it.
    const { calls } = mockFetch(mondayOps({ found: [ITEM_BOB, ITEM_ANA] }));
    const res = await server.call("monday_find_items", { board: "support", column: "Order number", value: "1042" }, AS_ANA);
    expect(res.data.items.map((i) => i.id)).toEqual(["501"]);
    expect(res.data.items[0].columns["Internal notes"]).toBeUndefined();
    expect(ops(calls, "FindItems")[0].variables.columns).toEqual([
      { column_id: "text_order", column_values: ["1042"] },
      { column_id: "email", column_values: ["Ana@Example.com"] },
    ]);
  });

  it("refuses an unverified customer on a customer board without calling monday", async () => {
    const { calls } = mockFetch(mondayOps({ found: [ITEM_ANA] }));
    const res = await server.call("monday_find_items", { board: "support", column: "Order number", value: "1042" }, ANONYMOUS);
    expect(res.error.code).toBe("PRECONDITION");
    expect(res.error.message).toMatch(/not verified/);
    expect(ops(calls, "FindItems")).toEqual([]);
  });

  it("refuses to search by someone else's email", async () => {
    mockFetch(mondayOps({ found: [ITEM_BOB] }));
    const res = await server.call("monday_find_items", { board: "support", column: "email", value: "bob@example.com" }, AS_ANA);
    expect(res.error.code).toBe("PRECONDITION");
  });

  it("refuses boards and hidden columns the business did not allow", async () => {
    mockFetch(mondayOps());
    let res = await server.call("monday_find_items", { board: "Payroll", value: "x" });
    expect(res.error.code).toBe("PRECONDITION");
    expect(res.error.message).toMatch(/Enabled boards: Product roadmap \(Product\), Support requests/);
    res = await server.call("monday_find_items", { board: "support", column: "Internal notes", value: "x" });
    expect(res.error.code).toBe("PRECONDITION");
    res = await server.call("monday_find_items", { board: "support", column: "Score", value: "x" });
    expect(res.error.code).toBe("BAD_INPUT");
    expect(res.error.message).toMatch(/cannot search/);
  });

  it("asks which board when several are enabled and none is named", async () => {
    mockFetch(mondayOps());
    const res = await server.call("monday_find_items", { value: "x" });
    expect(res.error.code).toBe("BAD_INPUT");
    expect(res.error.details.boards).toHaveLength(2);
  });

  it("says there are more when monday returns a cursor", async () => {
    mockFetch(mondayOps({ found: [ITEM_ANA], cursor: "abc" }));
    const res = await server.call("monday_find_items", { board: "support", column: "status", value: "Waiting for customer" });
    expect(res.data.more).toBe(true);
    expect(res.data.summary).toMatch(/more specific/);
  });

  it("maps an expired connection and a rate limit", async () => {
    mockFetch({ ...mondayOps(), BoardNames: UNAUTHORIZED });
    let res = await server.call("monday_find_items", { board: "support", value: "x" });
    expect(res.error.code).toBe("AUTH_FAILED");
    expect(res.error.message).toMatch(/reconnect/);
    resetCaches();
    mockFetch({ ...mondayOps(), FindItems: RATE_LIMITED });
    res = await server.call("monday_find_items", { board: "support", value: "x" });
    expect(res.error.code).toBe("RATE_LIMITED");
    expect(res.error.details.retryInSeconds).toBe(30);
  });
});

describe("monday_get_item", () => {
  it("returns the item with its columns and latest updates", async () => {
    const { calls } = mockFetch(mondayOps());
    const res = await server.call("monday_get_item", { item_id: "#501", updates: 1 }, AS_ANA);
    expect(res.isError).toBe(false);
    expect(ops(calls, "GetItem")[0].variables).toEqual({ ids: ["501"], updates: 1 });
    expect(res.data.item.columns).toEqual({
      Status: "Waiting for customer",
      Email: "ana@example.com",
      "Order number": "1042",
    });
    expect(res.data.updates).toEqual([
      { id: "9001", author: "Maria", at: "2026-12-05T10:00:00Z", text: "We sent a replacement." },
    ]);
    expect(res.data.summary).toBe(
      "Damaged mug on Support requests (Customer Success), group New requests, Status: Waiting for customer. " +
        "Latest update by Maria (2026-12-05T10:00:00Z): We sent a replacement.",
    );
  });

  it("finds the item by a unique column value", async () => {
    const { calls } = mockFetch(mondayOps({ found: [ITEM_ANA] }));
    const res = await server.call("monday_get_item", { board: "support", column: "order number", value: "1042" }, AS_STAFF);
    expect(res.data.item.id).toBe("501");
    expect(ops(calls, "GetItem")[0].variables.ids).toEqual(["501"]);
  });

  it("asks which item when the value matches several", async () => {
    mockFetch(mondayOps({ found: [ITEM_ANA, ITEM_BOB] }));
    const res = await server.call("monday_get_item", { board: "support", column: "status", value: "x" }, AS_STAFF);
    expect(res.error.code).toBe("BAD_INPUT");
    expect(res.error.details.matches.map((m) => m.id)).toEqual(["501", "502"]);
  });

  it("refuses someone else's item and items on boards that are not enabled", async () => {
    mockFetch(mondayOps({ items: [ITEM_BOB, { ...ROADMAP_ITEM, id: "999", board: { id: "3003", name: "HR" } }] }));
    let res = await server.call("monday_get_item", { item_id: "502" }, AS_ANA);
    expect(res.error.code).toBe("PRECONDITION");
    expect(res.text).not.toContain("bob@example.com");
    res = await server.call("monday_get_item", { item_id: "999" }, AS_STAFF);
    expect(res.error.code).toBe("PRECONDITION");
    expect(res.text).not.toContain("HR");
  });

  it("returns NOT_FOUND for an unknown or deleted item and BAD_INPUT for a non-id", async () => {
    mockFetch(mondayOps({ items: [{ ...ITEM_ANA, state: "deleted" }] }));
    expect((await server.call("monday_get_item", { item_id: "123" })).error.code).toBe("NOT_FOUND");
    expect((await server.call("monday_get_item", { item_id: "501" })).error.code).toBe("NOT_FOUND");
    expect((await server.call("monday_get_item", { item_id: "abc" })).error.code).toBe("BAD_INPUT");
  });
});

describe("monday_create_item", () => {
  it("creates the item in the named group with encoded column values and the verified email", async () => {
    const created = [];
    const { calls } = mockFetch(mondayOps({ created }));
    const res = await server.call(
      "monday_create_item",
      {
        board: "support",
        group: "new requests",
        item_name: "  Order 1042 arrived damaged ",
        column_values: {
          "Order number": "1042",
          Description: "Mug handle broken",
          priority: "high",
          Category: "shipping",
          "Due date": "2026-12-10",
          Phone: "+55 11 98765-4321",
          Status: "working on it",
        },
      },
      AS_ANA,
    );
    expect(res.isError).toBe(false);
    const [create] = ops(calls, "CreateItem");
    expect(create.query).toBe(CREATE_ITEM);
    expect(create.variables.boardId).toBe("1001");
    expect(create.variables.groupId).toBe("topics");
    expect(create.variables.itemName).toBe("Order 1042 arrived damaged");
    expect(JSON.parse(create.variables.columnValues)).toEqual({
      text_order: "1042",
      long_text: { text: "Mug handle broken" },
      priority: { index: 3 },
      dropdown: { labels: ["Shipping"] },
      date4: { date: "2026-12-10" },
      phone: { phone: "+5511987654321", countryShortName: "BR" },
      status: { index: 0 },
      email: { email: "Ana@Example.com", text: "Ana@Example.com" },
    });
    expect(res.data.status).toBe("CREATED");
    expect(res.data.summary).toBe(
      'Created "Order 1042 arrived damaged" on Support requests (Customer Success) in New requests (item 777).',
    );
  });

  it("refuses an unknown status label and lists the board's labels, without writing", async () => {
    const { calls } = mockFetch(mondayOps());
    const res = await server.call("monday_create_item", { board: "support", item_name: "x", column_values: { Status: "Escalated" } });
    expect(res.error.code).toBe("BAD_INPUT");
    expect(res.error.message).toMatch(/"Working on it", "Done", "Waiting for customer", "Stuck"/);
    expect(writeOps(calls)).toEqual([]);
  });

  it("refuses another customer's email, read-only boards, hidden and computed columns", async () => {
    const { calls } = mockFetch(mondayOps());
    let res = await server.call(
      "monday_create_item",
      { board: "support", item_name: "x", column_values: { Email: "bob@example.com" } },
      AS_ANA,
    );
    expect(res.error.code).toBe("PRECONDITION");
    res = await server.call("monday_create_item", { board: "roadmap", item_name: "x" });
    expect(res.error.code).toBe("PRECONDITION");
    expect(res.error.message).toMatch(/read-only/);
    res = await server.call("monday_create_item", { board: "support", item_name: "x", column_values: { "Internal notes": "x" } });
    expect(res.error.code).toBe("PRECONDITION");
    res = await server.call("monday_create_item", { board: "support", item_name: "x", column_values: { Score: "9" } });
    expect(res.error.code).toBe("BAD_INPUT");
    res = await server.call("monday_create_item", { board: "support", item_name: "x", column_values: { Phone: "98765-4321" } });
    expect(res.error.code).toBe("BAD_INPUT");
    expect(res.error.message).toMatch(/country code/);
    res = await server.call("monday_create_item", { board: "support", item_name: "x".repeat(256) });
    expect(res.error.code).toBe("BAD_INPUT");
    expect(writeOps(calls)).toEqual([]);
  });

  it("defaults to the only writable board and the top group", async () => {
    const created = [];
    mockFetch(mondayOps({ created }));
    const res = await server.call("monday_create_item", { item_name: "Callback request" }, AS_STAFF);
    expect(res.isError).toBe(false);
    expect(created[0]).toMatchObject({ boardId: "1001", groupId: null, columnValues: null });
  });

  it("never files an item under an email the caller did not verify, and marks unverified items", async () => {
    for (const who of [ANONYMOUS, { _meta: { "chat.hay/customer": { trust: "verified", source: "channel", externalId: "x", email: null, phone: "+5511987654321" } } }]) {
      const created = [];
      const updates = [];
      mockFetch(mondayOps({ created, updates }));
      const res = await server.call(
        "monday_create_item",
        { board: "support", item_name: "Refund please", column_values: { Email: "ana@example.com", "Order number": "1042" } },
        who,
      );
      expect(res.isError).toBe(false);
      expect(JSON.parse(created[0].columnValues)).toEqual({ text_order: "1042" });
      expect(updates).toHaveLength(1);
      expect(updates[0].itemId).toBe("777");
      expect(updates[0].body).toMatch(/^\[Unverified chat input.*Email given in the chat: ana@example\.com$/s);
      expect(created[0].itemName).toBe(who === ANONYMOUS ? "[Unverified] Refund please" : "Refund please");
    }
  });

  it("keeps the email staff give for the customer", async () => {
    const created = [];
    const updates = [];
    mockFetch(mondayOps({ created, updates }));
    await server.call("monday_create_item", { board: "support", item_name: "x", column_values: { Email: "bob@example.com" } });
    expect(JSON.parse(created[0].columnValues)).toEqual({ email: { email: "bob@example.com", text: "bob@example.com" } });
    expect(updates).toEqual([]);
  });

  it("does not replay a create that failed with a 5xx, and maps auth and rate limits", async () => {
    let { calls } = mockFetch({ ...mondayOps(), CreateItem: () => ({ status: 500, body: { error_message: "Internal" } }) });
    let res = await server.call("monday_create_item", { board: "support", item_name: "x" });
    expect(res.error.code).toBe("OUTCOME_UNKNOWN");
    expect(ops(calls, "CreateItem")).toHaveLength(1);
    ({ calls } = mockFetch({ ...mondayOps(), CreateItem: UNAUTHORIZED }));
    res = await server.call("monday_create_item", { board: "support", item_name: "x" });
    expect(res.error.code).toBe("AUTH_FAILED");
    mockFetch({ ...mondayOps(), CreateItem: RATE_LIMITED });
    res = await server.call("monday_create_item", { board: "support", item_name: "x" });
    expect(res.error.code).toBe("RATE_LIMITED");
  });
});

describe("monday_add_update", () => {
  it("adds an escaped update to the customer's own item", async () => {
    const updates = [];
    mockFetch(mondayOps({ updates }));
    const res = await server.call(
      "monday_add_update",
      { item_id: "501", text: "New address:\n<b>Rua A</b> & 12" },
      AS_ANA,
    );
    expect(res.isError).toBe(false);
    expect(updates).toEqual([{ itemId: "501", body: "New address:<br>&lt;b&gt;Rua A&lt;/b&gt; &amp; 12" }]);
    expect(res.data.summary).toBe('Added an update to "Damaged mug" on Support requests (Customer Success).');
  });

  it("refuses read-only boards, other customers' items and empty text without writing", async () => {
    const { calls } = mockFetch(mondayOps());
    expect((await server.call("monday_add_update", { item_id: "601", text: "hi" })).error.code).toBe("PRECONDITION");
    expect((await server.call("monday_add_update", { item_id: "502", text: "hi" }, AS_ANA)).error.code).toBe("PRECONDITION");
    expect((await server.call("monday_add_update", { item_id: "501", text: "  " })).error.code).toBe("BAD_INPUT");
    expect(writeOps(calls)).toEqual([]);
  });

  it("labels an update from a customer on a board without customers' items", async () => {
    process.env.MONDAY_WRITE_BOARDS += ",Product roadmap";
    for (const [who, labelled] of [[ANONYMOUS, true], [AS_ANA, true], [AS_STAFF, false]]) {
      resetCaches();
      const updates = [];
      mockFetch(mondayOps({ updates }));
      const res = await server.call("monday_add_update", { item_id: "601", text: "Me too" }, who);
      expect(res.isError).toBe(false);
      expect(updates[0].body.startsWith("[Unverified chat input")).toBe(labelled);
    }
  });

  it("returns NOT_FOUND for an unknown item", async () => {
    mockFetch(mondayOps({ items: [] }));
    expect((await server.call("monday_add_update", { item_id: "123", text: "hi" })).error.code).toBe("NOT_FOUND");
  });
});

describe("monday_change_status", () => {
  it("sets the label by its id and reports before and after", async () => {
    const changed = [];
    mockFetch(mondayOps({ changed }));
    const res = await server.call("monday_change_status", { item_id: "501", status: "done" });
    expect(res.isError).toBe(false);
    expect(changed).toEqual([{ boardId: "1001", itemId: "501", columnValues: JSON.stringify({ status: { index: 1 } }) }]);
    expect(res.data).toMatchObject({ status: "UPDATED", before: "Waiting for customer", after: "Done" });
  });

  it("is staff only: a customer cannot change even their own item's status", async () => {
    const { calls } = mockFetch(mondayOps());
    for (const who of [AS_ANA, ANONYMOUS]) {
      const res = await server.call("monday_change_status", { item_id: "501", status: "done" }, who);
      expect(res.error.code).toBe("PRECONDITION");
      expect(res.error.message).toMatch(/monday_add_update/);
    }
    expect(calls).toEqual([]);
  });

  it("does nothing when the item already has that status", async () => {
    const { calls } = mockFetch(mondayOps());
    const res = await server.call("monday_change_status", { item_id: "501", status: "Waiting for customer" });
    expect(res.data.status).toBe("UNCHANGED");
    expect(writeOps(calls)).toEqual([]);
  });

  it("refuses unknown labels and read-only boards without writing", async () => {
    const { calls } = mockFetch(mondayOps());
    let res = await server.call("monday_change_status", { item_id: "501", status: "Escalated" });
    expect(res.error.code).toBe("BAD_INPUT");
    expect(res.error.details.labels).toEqual(["Working on it", "Done", "Waiting for customer", "Stuck"]);
    res = await server.call("monday_change_status", { item_id: "601", status: "Shipped" });
    expect(res.error.code).toBe("PRECONDITION");
    expect(writeOps(calls)).toEqual([]);
  });

  it("uses the named status column and refuses a non-status column", async () => {
    const changed = [];
    mockFetch(mondayOps({ changed }));
    let res = await server.call("monday_change_status", { item_id: "501", status: "low", status_column: "priority" });
    expect(res.isError).toBe(false);
    expect(JSON.parse(changed[0].columnValues)).toEqual({ priority: { index: 4 } });
    res = await server.call("monday_change_status", { item_id: "501", status: "x", status_column: "Email" });
    expect(res.error.code).toBe("BAD_INPUT");
  });
});
