import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch, verified, NOBODY } = require("./harness");
const { contact, conversation, TEAMS, ADMINS } = require("./fixtures");
const { registerCustomerTools } = require("../tools/customers");
const { resetCache } = require("../lib/intercom");

let server;
beforeEach(() => {
  process.env.INTERCOM_ACCESS_TOKEN = "tok";
  delete process.env.INTERCOM_REGION;
  resetCache();
  server = createFakeServer();
  registerCustomerTools(server);
});

const lookups = [
  { path: "/teams", reply: () => TEAMS },
  { path: "/admins", reply: () => ADMINS },
];

describe("intercom_find_customer", () => {
  it("finds the contact by email and lists their recent conversations", async () => {
    const { calls } = mockFetch([
      {
        method: "POST",
        path: "/contacts/search",
        reply: () => ({
          type: "list",
          total_count: 2,
          data: [contact({ id: "lead1", role: "lead", last_seen_at: 1 }), contact()],
        }),
      },
      {
        method: "POST",
        path: "/conversations/search",
        reply: () => ({
          type: "conversation.list",
          total_count: 7,
          conversations: [conversation(), conversation({ id: "2", state: "closed", open: false })],
        }),
      },
      ...lookups,
    ]);

    const res = await server.call("intercom_find_customer", { email: "  Ana@Example.com " });
    expect(res.isError).toBe(false);
    const search = calls.find((c) => c.path === "/contacts/search");
    expect(search.body.query).toEqual({ field: "email", operator: "=", value: "ana@example.com" });
    const convSearch = calls.find((c) => c.path === "/conversations/search");
    expect(convSearch.body.query).toEqual({
      field: "contact_ids",
      operator: "=",
      value: "6762f14a1bb69f9f2193bbb3",
    });
    expect(res.data.contact).toMatchObject({
      name: "Ana Silva",
      role: "user",
      location: "Lisbon, Lisbon, Portugal",
    });
    expect(res.data.otherMatches).toEqual([{ id: "lead1", name: "Ana Silva", role: "lead" }]);
    expect(res.data.conversations[0]).toMatchObject({
      id: "215467893",
      status: "open",
      assignedTo: { team: "Support" },
      tags: ["refund"],
      firstMessage: "My mug arrived broken",
    });
    expect(res.data.moreConversations).toBe(5);
    expect(res.data.summary).toBe(
      "Ana Silva is an Intercom user with 7 conversations, 1 not closed (latest: 215467893, open).",
    );
  });

  it("shows the contact's custom attributes to staff only", async () => {
    const routes = [
      { method: "POST", path: "/contacts/search", reply: () => ({ data: [contact()] }) },
      { method: "POST", path: "/conversations/search", reply: () => ({ conversations: [] }) },
      ...lookups,
    ];
    mockFetch(routes);
    const staff = await server.call("intercom_find_customer", { email: "ana@example.com" });
    expect(staff.data.contact.customAttributes).toEqual({ plan: "pro" });
    mockFetch(routes);
    const ana = await server.call(
      "intercom_find_customer",
      { email: "ana@example.com" },
      verified({ email: "ana@example.com" }),
    );
    expect(ana.data.contact.customAttributes).toBeUndefined();
  });

  it("searches by phone when there is no email", async () => {
    const { calls } = mockFetch([
      { method: "POST", path: "/contacts/search", reply: () => ({ data: [contact()] }) },
      {
        method: "POST",
        path: "/conversations/search",
        reply: () => ({ conversations: [], total_count: 0 }),
      },
      ...lookups,
    ]);
    const res = await server.call("intercom_find_customer", { phone: "+351912345678" });
    expect(res.data.summary).toMatch(/with no conversations yet/);
    expect(calls[0].body.query).toEqual({ field: "phone", operator: "=", value: "+351912345678" });
  });

  it("returns NOT_FOUND with the hand-off as next step", async () => {
    mockFetch([{ method: "POST", path: "/contacts/search", reply: () => ({ data: [] }) }]);
    const res = await server.call("intercom_find_customer", { email: "x@example.com" });
    expect(res.isError).toBe(true);
    expect(JSON.parse(res.text)).toMatchObject({ code: "NOT_FOUND" });
    expect(res.text).toMatch(/intercom_hand_off_to_team/);
  });

  it("refuses a malformed email and an empty call without calling Intercom", async () => {
    const { calls } = mockFetch([]);
    expect(
      JSON.parse((await server.call("intercom_find_customer", { email: "ana" })).text).code,
    ).toBe("BAD_INPUT");
    expect(JSON.parse((await server.call("intercom_find_customer", {})).text).code).toBe(
      "BAD_INPUT",
    );
    expect(calls).toHaveLength(0);
  });

  it("only looks up the verified customer, and nobody for an unverified caller", async () => {
    const { calls } = mockFetch([
      { method: "POST", path: "/contacts/search", reply: () => ({ data: [contact()] }) },
      { method: "POST", path: "/conversations/search", reply: () => ({ conversations: [] }) },
      ...lookups,
    ]);
    const other = await server.call(
      "intercom_find_customer",
      { email: "someone@else.com" },
      verified({ email: "ana@example.com" }),
    );
    expect(JSON.parse(other.text).code).toBe("PRECONDITION");

    const nobody = await server.call(
      "intercom_find_customer",
      { email: "ana@example.com" },
      NOBODY,
    );
    expect(JSON.parse(nobody.text).code).toBe("PRECONDITION");
    expect(calls).toHaveLength(0);

    const own = await server.call(
      "intercom_find_customer",
      { email: "ANA@example.com" },
      verified({ email: "ana@example.com" }),
    );
    expect(own.isError).toBe(false);
  });

  it("checks ownership of a contact looked up by id", async () => {
    mockFetch([
      {
        path: "/contacts/abc",
        reply: () => contact({ id: "abc", email: "bob@x.com", phone: null }),
      },
    ]);
    const res = await server.call(
      "intercom_find_customer",
      { contact_id: "abc" },
      verified({ email: "ana@example.com" }),
    );
    expect(JSON.parse(res.text).code).toBe("PRECONDITION");
  });

  it("maps a revoked token to AUTH_FAILED", async () => {
    mockFetch([
      {
        method: "POST",
        path: "/contacts/search",
        reply: () => ({
          status: 401,
          body: { type: "error.list", errors: [{ code: "unauthorized" }] },
        }),
      },
    ]);
    const res = await server.call("intercom_find_customer", { email: "ana@example.com" });
    expect(JSON.parse(res.text)).toMatchObject({ code: "AUTH_FAILED", retryable: false });
  });
});
