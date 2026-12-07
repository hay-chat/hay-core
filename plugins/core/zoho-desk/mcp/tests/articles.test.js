/**
 * zoho_desk_search_articles against a stubbed Zoho Desk.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch, NOBODY } = require("./harness");
const { registerArticleTools, searchTerm } = require("../tools/articles");
const { timing } = require("../lib/client");

const found = [
  { id: "a1", title: "Reset your password", status: "Published", permission: "ALL", portalUrl: "https://desk.zoho.com/portal/shop/kb/articles/reset", category: { name: "Account" }, summary: "short" },
  { id: "a2", title: "Agent-only password tips", status: "Published", permission: "AGENTS" },
  { id: "a3", title: "Password draft", status: "Draft", permission: "ALL" },
  { id: "a4", title: "Members password", status: "Published", permission: "REGISTEREDUSERS" },
  { id: "a5", title: "Two-factor login", status: "Published", permission: "ALL" },
];

let server;
beforeEach(() => {
  process.env.ZOHO_DESK_URL = "https://desk.zoho.com";
  process.env.ZOHO_DESK_ACCESS_TOKEN = "tok";
  timing.backoffMs = 0;
  server = createFakeServer();
  registerArticleTools(server);
});

const error = (res) => JSON.parse(res.text);

describe("searchTerm", () => {
  it("searches the phrase and each word as a prefix", () => {
    expect(searchTerm("reset my password")).toBe("reset my password,reset*,password*");
    expect(searchTerm("a, b*c")).toBe("a b c");
  });
});

describe("zoho_desk_search_articles", () => {
  it("returns only published public articles, with their full text and link", async () => {
    const { calls } = mockFetch([
      { path: "/api/v1/articles/search", reply: () => ({ data: found, count: 5 }) },
      {
        path: /^\/api\/v1\/articles\/a\d$/,
        reply: ({ path }) => ({ id: path.split("/").pop(), answer: "<p>Go to <b>Settings</b> &amp; click Reset.</p>" }),
      },
    ]);
    const res = await server.call("zoho_desk_search_articles", { query: "reset password", limit: 1 }, NOBODY);
    expect(res.isError).toBe(false);
    expect(calls[0].query.get("_all")).toBe("reset password,reset*,password*");
    expect(calls[0].query.get("sortBy")).toBe("relevance");
    expect(res.data.articles).toEqual([
      {
        id: "a1",
        title: "Reset your password",
        category: "Account",
        url: "https://desk.zoho.com/portal/shop/kb/articles/reset",
        text: "Go to Settings & click Reset.",
      },
    ]);
    expect(res.data.more).toBe(1);
    expect(calls.filter((c) => c.path.startsWith("/api/v1/articles/a")).map((c) => c.path)).toEqual([
      "/api/v1/articles/a1",
    ]);
  });

  it("says found=false when nothing public matches (204)", async () => {
    mockFetch([{ path: "/api/v1/articles/search", reply: () => ({ status: 204, body: null }) }]);
    const res = await server.call("zoho_desk_search_articles", { query: "refund policy" });
    expect(res.data.found).toBe(false);
    expect(res.data.message).toMatch(/zoho_desk_create_ticket/);
  });

  it("refuses a query under three letters without calling Zoho", async () => {
    const { calls } = mockFetch([]);
    const res = await server.call("zoho_desk_search_articles", { query: " a* " });
    expect(error(res).code).toBe("BAD_INPUT");
    expect(calls).toEqual([]);
  });

  it("maps a missing scope and an outage", async () => {
    mockFetch([
      { path: "/api/v1/articles/search", reply: () => ({ status: 403, body: { errorCode: "SCOPE_MISMATCH" } }) },
    ]);
    const scope = await server.call("zoho_desk_search_articles", { query: "shipping" });
    expect(error(scope).code).toBe("SCOPE_MISSING");

    const { calls } = mockFetch([
      { path: "/api/v1/articles/search", reply: () => ({ status: 503, body: "" }) },
    ]);
    const down = await server.call("zoho_desk_search_articles", { query: "shipping" });
    expect(error(down).code).toBe("PROVIDER_DOWN");
    expect(calls.length).toBe(4);
  });
});
