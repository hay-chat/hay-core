import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch } = require("./harness");
const { article } = require("./fixtures");
const { registerArticleTools } = require("../tools/articles");

let server;
beforeEach(() => {
  process.env.INTERCOM_ACCESS_TOKEN = "tok";
  server = createFakeServer();
  registerArticleTools(server);
});

describe("intercom_search_help_articles", () => {
  it("searches published articles and returns their plain text and link", async () => {
    const { calls } = mockFetch([
      {
        path: "/articles/search",
        reply: () => ({
          type: "list",
          total_count: 8,
          data: { articles: [article(), article({ id: "56", title: "Refund times", body: null })] },
        }),
      },
    ]);
    const res = await server.call("intercom_search_help_articles", { query: " refund " });
    expect(Object.fromEntries(calls[0].query)).toEqual({
      phrase: "refund",
      state: "published",
      per_page: "5",
    });
    expect(res.data.articles[0]).toEqual({
      id: "55",
      title: "How to request a refund",
      description: "Refunds within 30 days",
      url: "https://help.store.test/en/articles/55-how-to-request-a-refund",
      text: "Open your order and click Request refund.\nRefunds take 5 days.",
      updatedAt: "2024-12-18T15:55:06.000Z",
    });
    expect(res.data.articles[1].text).toBeUndefined();
    expect(res.data.moreResults).toBe(6);
    expect(res.data.summary).toBe("Found 2 articles: How to request a refund; Refund times.");
  });

  it("returns NOT_FOUND when nothing matches (data is an empty array)", async () => {
    mockFetch([
      { path: "/articles/search", reply: () => ({ type: "list", total_count: 0, data: [] }) },
    ]);
    const res = await server.call("intercom_search_help_articles", { query: "teleport" });
    expect(JSON.parse(res.text)).toMatchObject({ code: "NOT_FOUND", retryable: false });
  });

  it("refuses an empty query without calling Intercom", async () => {
    const { calls } = mockFetch([]);
    const res = await server.call("intercom_search_help_articles", { query: "   " });
    expect(JSON.parse(res.text).code).toBe("BAD_INPUT");
    expect(calls).toHaveLength(0);
  });

  it("maps a missing articles permission to SCOPE_MISSING", async () => {
    mockFetch([
      {
        path: "/articles/search",
        reply: () => ({
          status: 403,
          body: { type: "error.list", errors: [{ code: "action_forbidden" }] },
        }),
      },
    ]);
    const res = await server.call("intercom_search_help_articles", { query: "refund" });
    expect(JSON.parse(res.text).code).toBe("SCOPE_MISSING");
  });
});
