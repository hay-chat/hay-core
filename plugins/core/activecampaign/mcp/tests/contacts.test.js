import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch, asVerified, AS_STAFF, ANONYMOUS } = require("./harness");
const { account, accountRoutes } = require("./fixtures");
const { registerContactTools } = require("../tools/contacts");
const { resetCaches } = require("../lib/activecampaign");

process.env.ACTIVECAMPAIGN_API_URL = "https://acme.api-us1.com";
process.env.ACTIVECAMPAIGN_API_KEY = "test-key";

let server;
let state;
beforeEach(() => {
  resetCaches();
  state = account();
  server = createFakeServer();
  registerContactTools(server);
});

const writes = (calls) => calls.filter((c) => c.method !== "GET");

describe("activecampaign_get_contact", () => {
  it("returns lists, tag names and deals with names, without custom fields", async () => {
    const { calls } = mockFetch(accountRoutes(state));
    const res = await server.call("activecampaign_get_contact", {});
    expect(res.isError).toBe(false);
    expect(res.data.found).toBe(true);
    expect(res.data.contact).toMatchObject({ id: "7", name: "Ana Souza", phone: "+5511912345678" });
    expect(res.data.lists).toEqual([
      { list: "Newsletter", status: "subscribed" },
      { list: "Product updates", status: "unsubscribed" },
    ]);
    expect(res.data.tags).toEqual(["vip"]);
    // Custom fields are the team's own data: not shown to the customer.
    expect(res.data.customFields).toBeUndefined();
    expect(res.data.deals[0]).toEqual({
      id: "50",
      title: "Annual plan",
      value: "$1,200.00",
      status: "open",
      pipeline: "Sales",
      stage: "Lead",
    });
    expect(res.data.summary).toContain("Subscribed to: Newsletter");
    expect(res.data.summary).toContain("Annual plan (Lead)");
    expect(calls[0].query.get("email")).toBe("ana@example.com");
    expect(calls.every((c) => c.init.headers["Api-Token"] === "test-key")).toBe(true);
    expect(calls.every((c) => c.url.host === "acme.api-us1.com")).toBe(true);
  });

  it("says found:false for an email that is not a contact", async () => {
    mockFetch(accountRoutes(state));
    const res = await server.call("activecampaign_get_contact", {}, asVerified("new@example.com"));
    expect(res.data).toMatchObject({ found: false, email: "new@example.com" });
  });

  it("refuses an anonymous visitor before calling ActiveCampaign", async () => {
    const { calls } = mockFetch(accountRoutes(state));
    const res = await server.call(
      "activecampaign_get_contact",
      { email: "ana@example.com" },
      ANONYMOUS,
    );
    expect(res.isError).toBe(true);
    expect(JSON.parse(res.text).code).toBe("PRECONDITION");
    expect(calls).toHaveLength(0);
  });

  it("refuses another person's email for a verified customer", async () => {
    const { calls } = mockFetch(accountRoutes(state));
    const res = await server.call("activecampaign_get_contact", { email: "bob@example.com" });
    expect(JSON.parse(res.text).code).toBe("PRECONDITION");
    expect(JSON.parse(res.text).message).toContain("ana@example.com");
    expect(calls).toHaveLength(0);
  });

  it("lets staff look anyone up, but asks for the email", async () => {
    mockFetch(accountRoutes(state));
    const missing = await server.call("activecampaign_get_contact", {}, AS_STAFF);
    expect(JSON.parse(missing.text).code).toBe("BAD_INPUT");
    const res = await server.call(
      "activecampaign_get_contact",
      { email: " Ana@Example.com " },
      AS_STAFF,
    );
    expect(res.data.found).toBe(true);
    expect(res.data.customFields).toEqual([{ field: "Company", value: "Acme" }]);
  });

  it("maps a rejected key to AUTH_FAILED", async () => {
    mockFetch([
      { path: "/contacts", reply: () => ({ status: 401, body: { message: "Unauthorized" } }) },
    ]);
    const res = await server.call("activecampaign_get_contact", {});
    const err = JSON.parse(res.text);
    expect(err.code).toBe("AUTH_FAILED");
    expect(err.message).toContain("reconnected");
  });

  it("reports RATE_LIMITED when ActiveCampaign asks for a long pause", async () => {
    const { calls } = mockFetch([
      {
        path: "/contacts",
        reply: () => ({ status: 429, body: {}, headers: { "retry-after": "30" } }),
      },
    ]);
    const res = await server.call("activecampaign_get_contact", {});
    expect(JSON.parse(res.text)).toMatchObject({ code: "RATE_LIMITED", retryable: true });
    expect(calls).toHaveLength(1);
  });

  it("waits out a short Retry-After and retries", async () => {
    let first = true;
    const routes = accountRoutes(state);
    routes.unshift({
      path: "/contacts",
      reply: (ctx) => {
        if (first) {
          first = false;
          return { status: 429, body: {}, headers: { "retry-after": "1" } };
        }
        return routes[1].reply(ctx);
      },
    });
    mockFetch(routes);
    const res = await server.call("activecampaign_get_contact", {});
    expect(res.data.found).toBe(true);
  }, 10000);
});

describe("activecampaign_update_contact", () => {
  it("syncs only the fields given, resolving custom fields by title or tag", async () => {
    const routes = accountRoutes(state);
    routes.push({
      method: "POST",
      path: "/contact/sync",
      reply: ({ body }) => ({
        status: 200,
        body: { contact: { id: "7", email: body.contact.email } },
      }),
    });
    const { calls } = mockFetch(routes);
    const res = await server.call("activecampaign_update_contact", {
      first_name: " Ana Paula ",
      custom_fields: { company: "Acme Ltda", "%BIRTHDAY%": "1990-04-02" },
    });
    expect(res.isError).toBe(false);
    const sync = writes(calls)[0];
    expect(sync.body).toEqual({
      contact: {
        email: "ana@example.com",
        firstName: "Ana Paula",
        fieldValues: [
          { field: "1", value: "Acme Ltda" },
          { field: "2", value: "1990-04-02" },
        ],
      },
    });
    expect(res.data).toMatchObject({
      created: false,
      updated: ["first name", "Company", "Birthday"],
    });
  });

  it("says when the contact was created", async () => {
    const routes = accountRoutes(state);
    routes.push({
      method: "POST",
      path: "/contact/sync",
      reply: () => ({ status: 201, body: { contact: { id: "99" } } }),
    });
    mockFetch(routes);
    const res = await server.call(
      "activecampaign_update_contact",
      { phone: "11 91234-5678" },
      asVerified("new@example.com"),
    );
    expect(res.data).toMatchObject({ created: true, contactId: "99" });
    expect(res.data.summary).toContain("Added new@example.com");
  });

  it("refuses an unknown custom field without writing", async () => {
    const { calls } = mockFetch(accountRoutes(state));
    const res = await server.call("activecampaign_update_contact", {
      custom_fields: { Shoe: "42" },
    });
    const err = JSON.parse(res.text);
    expect(err.code).toBe("NOT_FOUND");
    expect(err.message).toContain("Company");
    expect(writes(calls)).toHaveLength(0);
  });

  it("refuses an empty change", async () => {
    const { calls } = mockFetch(accountRoutes(state));
    const res = await server.call("activecampaign_update_contact", { first_name: "  " });
    expect(JSON.parse(res.text).code).toBe("BAD_INPUT");
    expect(calls).toHaveLength(0);
  });

  it("relays ActiveCampaign's validation error", async () => {
    mockFetch([
      {
        method: "POST",
        path: "/contact/sync",
        reply: () => ({ status: 422, body: { errors: [{ title: "Email address is not valid" }] } }),
      },
    ]);
    const res = await server.call("activecampaign_update_contact", { last_name: "Lima" });
    const err = JSON.parse(res.text);
    expect(err.code).toBe("BAD_INPUT");
    expect(err.message).toContain("Email address is not valid");
  });

  it("never replays a write that failed with a 5xx", async () => {
    const { calls } = mockFetch([
      { method: "POST", path: "/contact/sync", reply: () => ({ status: 502, body: {} }) },
    ]);
    const res = await server.call("activecampaign_update_contact", { last_name: "Lima" });
    expect(JSON.parse(res.text).code).toBe("OUTCOME_UNKNOWN");
    expect(calls).toHaveLength(1);
  });
});

describe("activecampaign_add_note", () => {
  const noteRoute = (status = 201) => ({
    method: "POST",
    path: "/notes",
    reply: () => ({
      status,
      body: status === 201 ? { note: { id: "300" } } : { message: "Forbidden" },
    }),
  });

  it("adds a note to the contact", async () => {
    const { calls } = mockFetch([...accountRoutes(state), noteRoute()]);
    const res = await server.call("activecampaign_add_note", { note: "Asked for a quote." });
    expect(writes(calls)[0].body).toEqual({
      note: { note: "Asked for a quote.", reltype: "Subscriber", relid: 7 },
    });
    expect(res.data.noteId).toBe("300");
  });

  it("adds a note to one of the contact's deals", async () => {
    const { calls } = mockFetch([...accountRoutes(state), noteRoute()]);
    const res = await server.call("activecampaign_add_note", {
      note: "Wants annual.",
      deal: "annual",
    });
    expect(writes(calls)[0].body.note).toMatchObject({ reltype: "Deal", relid: 50 });
    expect(res.data.summary).toContain('deal "Annual plan"');
  });

  it("refuses a deal that is not the contact's", async () => {
    const { calls } = mockFetch([...accountRoutes(state), noteRoute()]);
    const res = await server.call("activecampaign_add_note", { note: "x", deal: "Enterprise" });
    expect(JSON.parse(res.text).code).toBe("NOT_FOUND");
    expect(writes(calls)).toHaveLength(0);
  });

  it("needs an existing contact", async () => {
    const { calls } = mockFetch([...accountRoutes(state), noteRoute()]);
    const res = await server.call(
      "activecampaign_add_note",
      { note: "x" },
      asVerified("new@example.com"),
    );
    expect(JSON.parse(res.text).code).toBe("NOT_FOUND");
    expect(writes(calls)).toHaveLength(0);
  });

  it("maps a missing permission to SCOPE_MISSING", async () => {
    mockFetch([...accountRoutes(state), noteRoute(403)]);
    const res = await server.call("activecampaign_add_note", { note: "x" });
    expect(JSON.parse(res.text).code).toBe("SCOPE_MISSING");
  });
});
