import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch, asVerified, ANONYMOUS, AS_STAFF } = require("./harness");
const { account, accountRoutes } = require("./fixtures");
const { registerListTools } = require("../tools/lists");
const { resetCaches } = require("../lib/brevo");

process.env.BREVO_API_KEY = "xkeysib-test";

let server;
let state;
beforeEach(() => {
  resetCaches();
  state = account();
  server = createFakeServer();
  registerListTools(server);
});

const writes = (calls) => calls.filter((c) => c.method !== "GET");
const err = (res) => JSON.parse(res.text);

function listRoute(action, { fail = false } = {}) {
  return {
    method: "POST",
    path: new RegExp(`^/contacts/lists/\\d+/contacts/${action}$`),
    reply: ({ body }) => ({
      status: 201,
      body: {
        contacts: fail
          ? { success: [], failure: body.emails }
          : { success: body.emails, failure: [] },
      },
    }),
  };
}

describe("brevo_add_to_list", () => {
  it("adds an existing contact to a list matched by name", async () => {
    const { calls } = mockFetch([...accountRoutes(state), listRoute("add")]);
    const res = await server.call("brevo_add_to_list", { list: "partners" });
    expect(res.data).toMatchObject({ list: "Partners", contactCreated: false });
    expect(writes(calls)).toHaveLength(1);
    expect(writes(calls)[0].path).toBe("/contacts/lists/3/contacts/add");
    expect(writes(calls)[0].body).toEqual({ emails: ["ana@example.com"] });
  });

  it("re-adds a list the customer left earlier, when they ask", async () => {
    const { calls } = mockFetch([...accountRoutes(state), listRoute("add")]);
    const res = await server.call("brevo_add_to_list", { list: "Product updates" });
    expect(res.isError).toBe(false);
    expect(writes(calls)[0].path).toBe("/contacts/lists/2/contacts/add");
  });

  it("is a no-op when already on the list", async () => {
    const { calls } = mockFetch([...accountRoutes(state), listRoute("add")]);
    const res = await server.call("brevo_add_to_list", { list: "Newsletter" });
    expect(res.data.alreadyOnList).toBe(true);
    expect(writes(calls)).toHaveLength(0);
  });

  it("creates a new contact straight onto the list", async () => {
    const { calls } = mockFetch([
      ...accountRoutes(state),
      { method: "POST", path: "/contacts", reply: () => ({ status: 201, body: { id: 42 } }) },
    ]);
    const res = await server.call(
      "brevo_add_to_list",
      { list: "Newsletter" },
      asVerified("new@example.com"),
    );
    expect(res.data).toMatchObject({ contactCreated: true, contactId: 42 });
    expect(writes(calls)[0].body).toEqual({ email: "new@example.com", listIds: [1] });
  });

  it("refuses a blocklisted contact and never lifts the blocklist", async () => {
    state.contacts[0].emailBlacklisted = true;
    const { calls } = mockFetch([...accountRoutes(state), listRoute("add")]);
    const res = await server.call("brevo_add_to_list", { list: "Partners" });
    expect(err(res).code).toBe("PRECONDITION");
    expect(err(res).message).toContain("form");
    expect(writes(calls)).toHaveLength(0);
  });

  it("returns the candidates for an ambiguous list name", async () => {
    const { calls } = mockFetch(accountRoutes(state));
    const res = await server.call("brevo_add_to_list", { list: "p" });
    expect(err(res).code).toBe("BAD_INPUT");
    expect(err(res).details.matches.map((m) => m.name)).toEqual(["Product updates", "Partners"]);
    expect(writes(calls)).toHaveLength(0);
  });

  it("lists the available lists for an unknown name", async () => {
    mockFetch(accountRoutes(state));
    const res = await server.call("brevo_add_to_list", { list: "VIP club" });
    expect(err(res).code).toBe("NOT_FOUND");
    expect(err(res).message).toContain("Newsletter");
  });

  it("reports Brevo's failure entry", async () => {
    mockFetch([...accountRoutes(state), listRoute("add", { fail: true })]);
    const res = await server.call("brevo_add_to_list", { list: "Partners" });
    expect(err(res).code).toBe("PROVIDER_REFUSED");
  });

  it("refuses an anonymous visitor", async () => {
    const { calls } = mockFetch(accountRoutes(state));
    const res = await server.call("brevo_add_to_list", { list: "Partners" }, ANONYMOUS);
    expect(err(res).code).toBe("PRECONDITION");
    expect(calls).toHaveLength(0);
  });

  it("adds to a list only on the verified customer's own word, never staff's", async () => {
    const { calls } = mockFetch([...accountRoutes(state), listRoute("add")]);
    for (const extra of [AS_STAFF, asVerified("bob@example.com")]) {
      const res = await server.call(
        "brevo_add_to_list",
        { email: "ana@example.com", list: "Partners" },
        extra,
      );
      expect(err(res).code).toBe("PRECONDITION");
    }
    expect(calls).toHaveLength(0);
  });

  it("maps a rejected key on the write to AUTH_FAILED", async () => {
    mockFetch([
      ...accountRoutes(state),
      {
        method: "POST",
        path: /contacts\/add$/,
        reply: () => ({ status: 401, body: { code: "unauthorized", message: "Key not found" } }),
      },
    ]);
    expect(err(await server.call("brevo_add_to_list", { list: "Partners" })).code).toBe(
      "AUTH_FAILED",
    );
  });
});

describe("brevo_remove_from_list", () => {
  it("removes the contact from one list", async () => {
    const { calls } = mockFetch([...accountRoutes(state), listRoute("remove")]);
    const res = await server.call("brevo_remove_from_list", { list: "newsletter" });
    expect(res.data).toMatchObject({ list: "Newsletter", removed: true });
    expect(writes(calls)[0].path).toBe("/contacts/lists/1/contacts/remove");
    expect(writes(calls)[0].body).toEqual({ emails: ["ana@example.com"] });
    expect(writes(calls)[0].body.all).toBeUndefined();
  });

  it("is a no-op when not on the list or not a contact", async () => {
    const { calls } = mockFetch([...accountRoutes(state), listRoute("remove")]);
    expect((await server.call("brevo_remove_from_list", { list: "Partners" })).data.removed).toBe(
      false,
    );
    const unknown = await server.call(
      "brevo_remove_from_list",
      { list: "Partners" },
      asVerified("x@example.com"),
    );
    expect(unknown.data.removed).toBe(false);
    expect(writes(calls)).toHaveLength(0);
  });

  it("asks which list and points to brevo_unsubscribe for 'all'", async () => {
    mockFetch(accountRoutes(state));
    const res = await server.call("brevo_remove_from_list", { list: " " });
    expect(err(res).message).toContain("brevo_unsubscribe");
  });

  it("reports RATE_LIMITED on a long pause without replaying", async () => {
    const { calls } = mockFetch([
      ...accountRoutes(state),
      {
        method: "POST",
        path: /contacts\/remove$/,
        reply: () => ({ status: 429, body: {}, headers: { "x-sib-ratelimit-reset": "60" } }),
      },
    ]);
    const res = await server.call("brevo_remove_from_list", { list: "Newsletter" });
    expect(err(res).code).toBe("RATE_LIMITED");
    expect(writes(calls)).toHaveLength(1);
  });

  it("reports OUTCOME_UNKNOWN and does not replay a write after a network error", async () => {
    const routes = accountRoutes(state);
    const { calls } = mockFetch(routes);
    const stub = global.fetch;
    global.fetch = async (input, init = {}) => {
      if ((init.method || "GET") === "POST") {
        calls.push({ method: "POST" });
        throw new Error("socket hang up");
      }
      return stub(input, init);
    };
    const res = await server.call("brevo_remove_from_list", { list: "Newsletter" });
    expect(err(res).code).toBe("OUTCOME_UNKNOWN");
    expect(err(res).message).toContain("brevo_get_contact");
    expect(writes(calls)).toHaveLength(1);
  });
});
