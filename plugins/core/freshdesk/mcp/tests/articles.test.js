import { createRequire } from "node:module";
import { describe, it, expect, beforeEach } from "vitest";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch, ANONYMOUS } = require("./harness");
const { registerArticleTools } = require("../tools/articles");

let server;
beforeEach(() => {
  server = createFakeServer();
  registerArticleTools(server);
});

const article = (id, extra = {}) => ({
  id,
  title: `Article ${id}`,
  status: 2,
  folder_visibility: 1,
  category_name: "Orders",
  folder_name: "Returns",
  description: "<p>Send it back <b>within 30 days</b>.</p>",
  description_text: "Send it back within 30 days.",
  updated_at: "2026-10-01T00:00:00Z",
  ...extra,
});

describe("freshdesk_search_articles", () => {
  it("returns only published articles visible to all users, with a portal link", async () => {
    const { calls } = mockFetch([
      {
        path: "/search/solutions",
        reply: () => [
          article(1, { status: 1 }), // draft
          article(2, { folder_visibility: 3 }), // agents only
          article(3),
          article(4, { folder_visibility: 4 }), // selected companies
        ],
      },
    ]);
    const res = await server.call(
      "freshdesk_search_articles",
      { query: " return policy " },
      ANONYMOUS,
    );
    expect(calls[0].query.get("term")).toBe("return policy");
    expect(res.data.articles).toEqual([
      expect.objectContaining({
        id: 3,
        text: "Send it back within 30 days.",
        url: "https://acme.freshdesk.com/support/solutions/articles/3",
      }),
    ]);
  });

  it("caps the list and says how many more there are", async () => {
    mockFetch([
      { path: "/search/solutions", reply: () => [1, 2, 3, 4, 5, 6].map((i) => article(i)) },
    ]);
    const res = await server.call("freshdesk_search_articles", { query: "x", limit: 2 });
    expect(res.data.articles).toHaveLength(2);
    expect(res.data.more).toBe(4);
  });

  it("says found=false when nothing public matches", async () => {
    mockFetch([{ path: "/search/solutions", reply: () => [article(1, { status: 1 })] }]);
    const res = await server.call("freshdesk_search_articles", { query: "warranty" });
    expect(res.data.found).toBe(false);
    expect(res.data.message).toMatch(/freshdesk_create_ticket/);
  });

  it("refuses an empty query without calling Freshdesk", async () => {
    const { calls } = mockFetch([]);
    const res = await server.call("freshdesk_search_articles", { query: "  " });
    expect(res.error.code).toBe("BAD_INPUT");
    expect(calls).toHaveLength(0);
  });

  it("maps a missing permission to SCOPE_MISSING", async () => {
    mockFetch([{ path: "/search/solutions", reply: () => ({ status: 403, body: {} }) }]);
    const res = await server.call("freshdesk_search_articles", { query: "x" });
    expect(res.error.code).toBe("SCOPE_MISSING");
  });
});
