/**
 * The read tools that are not about one conversation: customer look-up, inbox
 * list and Docs search, against a stubbed Help Scout API.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch, verified, NOBODY } = require("./harness");
const { registerCustomerTools } = require("../tools/customers");
const { registerMailboxTools } = require("../tools/mailboxes");
const { registerDocsTools } = require("../tools/docs");
const { resetTokenCache } = require("../lib/client");
const { conversation, customer, mailboxes, conversationList } = require("./fixtures");

let server;
beforeEach(() => {
  process.env.HELPSCOUT_ACCESS_TOKEN = "tok";
  process.env.HELPSCOUT_DOCS_API_KEY = "docs-key";
  delete process.env.HELPSCOUT_DOCS_SITE_ID;
  delete process.env.HELPSCOUT_DEFAULT_MAILBOX;
  resetTokenCache();
  server = createFakeServer();
  registerCustomerTools(server);
  registerMailboxTools(server);
  registerDocsTools(server);
});

describe("helpscout_find_customer", () => {
  const routes = (found = [customer()]) => [
    { path: "/v3/customers/search", reply: () => ({ _embedded: { customers: found } }) },
    { path: "/v2/customers/100", reply: () => customer() },
    {
      path: "/v2/conversations",
      reply: () =>
        conversationList([
          conversation(),
          conversation({ id: 2, number: 1200, subject: "Old order", status: "closed" }),
        ]),
    },
  ];

  it("returns the verified customer's profile and recent conversations", async () => {
    const { calls } = mockFetch(routes());
    const res = await server.call(
      "helpscout_find_customer",
      { email: "bear@acme.test" },
      verified({ email: "Bear@Acme.test" }),
    );
    expect(calls[0].query.get("query")).toBe("email:(Bear@Acme.test)");
    const list = calls.find((c) => c.path === "/v2/conversations");
    expect(list.query.get("query")).toBe("(customerIds:100)");
    expect(list.query.get("status")).toBe("all");

    expect(res.data.customer).toEqual({
      id: 100,
      name: "Vernon Bear",
      emails: ["bear@acme.test"],
      phones: ["+1 555 0100"],
      jobTitle: "CEO",
      organization: "Acme, Inc",
      location: "Dallas",
      conversationCount: 3,
      createdAt: "2026-01-23T12:34:12Z",
    });
    expect(res.data.recentConversations.map((c) => c.number)).toEqual([1234, 1200]);
    expect(res.data.recentConversations[0].preview).toBeUndefined();
    expect(res.data.summary).toBe(
      'Vernon Bear has 2 Help Scout conversations; open now: #1234 "Where is my refund?" (active).',
    );
  });

  it("shows staff the team's private notes about the customer", async () => {
    mockFetch(routes());
    const res = await server.call("helpscout_find_customer", { email: "bear@acme.test" });
    expect(res.data.customer.teamNotes).toBe("Difficult customer");
    expect(res.data.recentConversations[0].preview).toBeDefined();
  });

  it("refuses an unverified caller and another person's email, calling nothing", async () => {
    const { calls } = mockFetch(routes());
    const none = await server.call("helpscout_find_customer", { email: "bear@acme.test" }, NOBODY);
    expect(none.error.code).toBe("PRECONDITION");
    const other = await server.call(
      "helpscout_find_customer",
      { email: "bear@acme.test" },
      verified({ email: "me@x.test" }),
    );
    expect(other.error.code).toBe("PRECONDITION");
    expect(calls).toEqual([]);
  });

  it("says the customer is new when nobody matches", async () => {
    mockFetch(routes([]));
    const res = await server.call("helpscout_find_customer", { email: "new@x.test" });
    expect(res.error.code).toBe("NOT_FOUND");
    expect(res.error.message).toMatch(/helpscout_create_conversation/);
  });

  it("maps a missing directory permission", async () => {
    mockFetch([{ path: "/v3/customers/search", reply: () => ({ status: 403, body: {} }) }]);
    const res = await server.call("helpscout_find_customer", { email: "bear@acme.test" });
    expect(res.error.code).toBe("SCOPE_MISSING");
  });
});

describe("helpscout_list_mailboxes", () => {
  it("lists inboxes and the configured default", async () => {
    process.env.HELPSCOUT_DEFAULT_MAILBOX = "Support";
    mockFetch([{ path: "/v2/mailboxes", reply: () => mailboxes() }]);
    const res = await server.call("helpscout_list_mailboxes");
    expect(res.data).toEqual({
      mailboxes: [{ id: 85, name: "Support", email: "support@store.test" }],
      defaultInbox: "Support",
      summary: "Inboxes: Support.",
    });
  });

  it("reports an expired connection", async () => {
    mockFetch([{ path: "/v2/mailboxes", reply: () => ({ status: 401, body: {} }) }]);
    const res = await server.call("helpscout_list_mailboxes");
    expect(res.error.code).toBe("AUTH_FAILED");
  });
});

describe("helpscout_search_docs", () => {
  const items = [
    { id: "a1", name: "Change your address", preview: "How to change…", url: "https://x/a1" },
    { id: "a2", name: "Shipping times", preview: "We ship…", url: "https://x/a2" },
  ];

  it("searches published articles and returns the text of the best ones", async () => {
    process.env.HELPSCOUT_DOCS_SITE_ID = "site-1";
    const { calls } = mockFetch([
      {
        host: "docsapi.helpscout.net",
        path: "/v1/search/articles",
        reply: () => ({ articles: { page: 1, pages: 1, count: 2, items } }),
      },
      {
        host: "docsapi.helpscout.net",
        path: "/v1/articles/a1",
        reply: () => ({
          article: { id: "a1", text: "<h2>Steps</h2><p>Go to <b>Account</b>.</p>", publicUrl: "https://docs/a1" },
        }),
      },
      { host: "docsapi.helpscout.net", path: "/v1/articles/a2", reply: () => ({ status: 500, body: "" }) },
    ]);
    const res = await server.call(
      "helpscout_search_docs",
      { query: " change address " },
      verified({ email: "a@b.test" }),
    );
    const search = calls[0];
    expect(search.query.get("query")).toBe("change address");
    expect(search.query.get("status")).toBe("published");
    expect(search.query.get("visibility")).toBe("public");
    expect(search.query.get("siteId")).toBe("site-1");
    expect(res.data.articles).toEqual([
      { id: "a1", title: "Change your address", url: "https://docs/a1", text: "Steps\nGo to Account." },
      // A failed detail falls back to the search preview.
      { id: "a2", title: "Shipping times", url: "https://x/a2", text: "We ship…" },
    ]);
    expect(res.data.summary).toBe('Found 2 articles; best match: "Change your address" (https://docs/a1).');
  }, 15000);

  it("lets staff search private collections too", async () => {
    const { calls } = mockFetch([
      { path: "/v1/search/articles", reply: () => ({ articles: { count: 1, items: [items[0]] } }) },
      { path: "/v1/articles/a1", reply: () => ({ article: { text: "x" } }) },
    ]);
    await server.call("helpscout_search_docs", { query: "address" });
    expect(calls[0].query.get("visibility")).toBe("all");
  });

  it("says what to do when nothing matches, and maps a rejected key", async () => {
    mockFetch([{ path: "/v1/search/articles", reply: () => ({ articles: { count: 0, items: [] } }) }]);
    const none = await server.call("helpscout_search_docs", { query: "warp drive" });
    expect(none.error.code).toBe("NOT_FOUND");

    mockFetch([{ path: "/v1/search/articles", reply: () => ({ status: 401, body: { error: "x" } }) }]);
    const rejected = await server.call("helpscout_search_docs", { query: "x" });
    expect(rejected.error.code).toBe("AUTH_FAILED");
  });
});
