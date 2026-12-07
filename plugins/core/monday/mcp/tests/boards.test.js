import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch } = require("./harness");
const { setEnv, mondayOps } = require("./fixtures");
const { resetCaches, parseBoardRef } = require("../lib/boards");
const { setTiming } = require("../lib/client");
const { registerBoardTools } = require("../tools/boards");

let server;
beforeEach(() => {
  setEnv();
  resetCaches();
  setTiming({ maxWaitMs: 5, backoffMs: 1 });
  server = createFakeServer();
  registerBoardTools(server);
});

describe("parseBoardRef", () => {
  it("reads links, ids and names", () => {
    expect(parseBoardRef("https://acme.monday.com/boards/123/views/9")).toEqual({ id: "123", raw: "https://acme.monday.com/boards/123/views/9" });
    expect(parseBoardRef("123")).toEqual({ id: "123", raw: "123" });
    expect(parseBoardRef("Support")).toEqual({ name: "Support", raw: "Support" });
  });
});

describe("monday_list_boards", () => {
  it("lists the allowed boards with access, groups, visible columns and labels", async () => {
    const { calls } = mockFetch(mondayOps());
    const res = await server.call("monday_list_boards");
    expect(calls.map((c) => c.op)).toEqual(["BoardNames", "BoardsById"]);
    expect(calls[1].variables).toEqual({ ids: ["2002", "1001"] });
    const [roadmap, support] = res.data.boards;
    expect(roadmap).toMatchObject({ name: "Product roadmap", access: "read only", customerItems: false });
    expect(roadmap.columns[1]).toEqual({ title: "Stage", type: "status", labels: ["Planned", "Shipped"] });
    expect(support).toMatchObject({ id: "1001", access: "read and change", customerItems: true, groups: ["New requests", "Done"] });
    expect(support.columns.map((c) => c.title)).not.toContain("Internal notes");
    expect(support.columns.find((c) => c.title === "Category").labels).toEqual(["Billing", "Shipping"]);
    expect(res.data.problems).toBeUndefined();
  });

  it("reports entries it cannot resolve", async () => {
    process.env.MONDAY_READ_BOARDS = "Product roadmap\nPayroll\n4040";
    mockFetch(mondayOps());
    const res = await server.call("monday_list_boards");
    expect(res.data.boards).toHaveLength(2);
    expect(res.data.problems).toEqual([
      '"Payroll": no board with that name is visible to the connected user.',
      "Board 4040 is not visible to the connected user (or was archived).",
    ]);
  });

  it("maps an expired token", async () => {
    mockFetch({ ...mondayOps(), BoardNames: () => ({ status: 401, body: {} }) });
    const res = await server.call("monday_list_boards");
    expect(res.error.code).toBe("AUTH_FAILED");
  });
});
