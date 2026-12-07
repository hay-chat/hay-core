import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch, asVerified, AS_STAFF, ANONYMOUS } = require("./harness");
const { account, accountRoutes } = require("./fixtures");
const { registerContactTools } = require("../tools/contacts");
const { resetCaches } = require("../lib/brevo");

process.env.BREVO_API_KEY = "xkeysib-test";

let server;
let state;
beforeEach(() => {
  resetCaches();
  state = account();
  server = createFakeServer();
  registerContactTools(server);
});

const writes = (calls) => calls.filter((c) => c.method !== "GET");
const err = (res) => JSON.parse(res.text);

/** PUT /contacts/{email}: applies the body to state and answers 204. */
function putRoute() {
  return {
    method: "PUT",
    path: /^\/contacts\/[^/]+@[^/]+$/,
    reply: ({ path, body }) => {
      const contact = state.contacts.find((c) => path.endsWith(c.email));
      if (!contact)
        return {
          status: 404,
          body: { code: "document_not_found", message: "Contact does not exist" },
        };
      if (body.attributes) Object.assign(contact.attributes, body.attributes);
      if (body.emailBlacklisted !== undefined) contact.emailBlacklisted = body.emailBlacklisted;
      return { status: 204, body: null };
    },
  };
}

describe("brevo_get_contact", () => {
  it("returns name, blocklist state and list names, without other attributes", async () => {
    const { calls } = mockFetch(accountRoutes(state));
    const res = await server.call("brevo_get_contact", {});
    expect(res.isError).toBe(false);
    expect(res.data).toMatchObject({
      found: true,
      contact: { id: 7, name: "Ana Souza", phone: "+5511912345678" },
      emailBlocklisted: false,
      smsBlocklisted: false,
      lists: ["Newsletter"],
      unsubscribedLists: ["Product updates"],
    });
    // Other attributes are the team's own data: not shown to the customer.
    expect(res.data).not.toHaveProperty("attributes");
    expect(res.data.summary).toContain("On lists: Newsletter");
    expect(calls[0].path).toBe("/contacts/ana@example.com");
    expect(calls.every((c) => c.init.headers["api-key"] === "xkeysib-test")).toBe(true);
    expect(calls.every((c) => c.url.host === "api.brevo.com")).toBe(true);
  });

  it("says when the contact is blocklisted for email", async () => {
    state.contacts[0].emailBlacklisted = true;
    mockFetch(accountRoutes(state));
    const res = await server.call("brevo_get_contact", {});
    expect(res.data.emailBlocklisted).toBe(true);
    expect(res.data.summary).toContain("blocklisted");
  });

  it("says found:false for an email that is not a contact", async () => {
    mockFetch(accountRoutes(state));
    const res = await server.call("brevo_get_contact", {}, asVerified("new@example.com"));
    expect(res.data).toMatchObject({ found: false, email: "new@example.com" });
  });

  it("refuses an anonymous visitor before calling Brevo", async () => {
    const { calls } = mockFetch(accountRoutes(state));
    const res = await server.call("brevo_get_contact", { email: "ana@example.com" }, ANONYMOUS);
    expect(err(res).code).toBe("PRECONDITION");
    expect(calls).toHaveLength(0);
  });

  it("refuses another person's email for a verified customer", async () => {
    const { calls } = mockFetch(accountRoutes(state));
    const res = await server.call("brevo_get_contact", { email: "bob@example.com" });
    expect(err(res).code).toBe("PRECONDITION");
    expect(err(res).message).toContain("ana@example.com");
    expect(calls).toHaveLength(0);
  });

  it("lets staff look anyone up, but asks for the email", async () => {
    mockFetch(accountRoutes(state));
    const missing = await server.call("brevo_get_contact", {}, AS_STAFF);
    expect(err(missing).code).toBe("BAD_INPUT");
    const res = await server.call("brevo_get_contact", { email: " Ana@Example.com " }, AS_STAFF);
    expect(res.data.found).toBe(true);
    expect(res.data.attributes).toEqual({ COMPANY: "Acme" });
  });

  it("maps a rejected key to AUTH_FAILED", async () => {
    mockFetch([
      {
        path: /^\/contacts\//,
        reply: () => ({ status: 401, body: { code: "unauthorized", message: "Key not found" } }),
      },
    ]);
    const res = await server.call("brevo_get_contact", {});
    expect(err(res).code).toBe("AUTH_FAILED");
    expect(err(res).message).toContain("reconnected");
  });

  it("maps a 400 'unauthorized' body to AUTH_FAILED too", async () => {
    mockFetch([
      {
        path: /^\/contacts\//,
        reply: () => ({ status: 400, body: { code: "unauthorized", message: "Key not found" } }),
      },
    ]);
    expect(err(await server.call("brevo_get_contact", {})).code).toBe("AUTH_FAILED");
  });

  it("reports RATE_LIMITED when Brevo asks for a long pause", async () => {
    const { calls } = mockFetch([
      {
        path: /^\/contacts\//,
        reply: () => ({ status: 429, body: {}, headers: { "x-sib-ratelimit-reset": "40" } }),
      },
    ]);
    const res = await server.call("brevo_get_contact", {});
    expect(err(res)).toMatchObject({ code: "RATE_LIMITED", retryable: true });
    expect(calls).toHaveLength(1);
  });

  it("waits out a short x-sib-ratelimit-reset and retries", async () => {
    let first = true;
    const routes = accountRoutes(state);
    const lookup = routes.find((r) => String(r.path).includes("@"));
    routes.unshift({
      path: lookup.path,
      reply: (ctx) => {
        if (first) {
          first = false;
          return { status: 429, body: {}, headers: { "x-sib-ratelimit-reset": "0" } };
        }
        return lookup.reply(ctx);
      },
    });
    mockFetch(routes);
    const res = await server.call("brevo_get_contact", {});
    expect(res.data.found).toBe(true);
  });

  it("retries a GET after a 5xx and reports PROVIDER_DOWN when it persists", async () => {
    const { calls } = mockFetch([
      { path: /^\/contacts\//, reply: () => ({ status: 503, body: { message: "down" } }) },
    ]);
    const res = await server.call("brevo_get_contact", {});
    expect(err(res).code).toBe("PROVIDER_DOWN");
    expect(calls).toHaveLength(4);
  }, 15000);
});

describe("brevo_update_contact", () => {
  it("PUTs only the given attributes, resolving names and types", async () => {
    const routes = [...accountRoutes(state), putRoute()];
    const { calls } = mockFetch(routes);
    const res = await server.call("brevo_update_contact", {
      first_name: " Ana Paula ",
      phone: "+55 (11) 98888-7777",
      attributes: {
        company: "Acme Ltda",
        birthday: "1990-04-02",
        seats: "20",
        vip: "sim",
        plan: "pro",
        interests: ["shoes"],
      },
    });
    expect(res.isError).toBe(false);
    const put = writes(calls)[0];
    expect(put.method).toBe("PUT");
    expect(put.path).toBe("/contacts/ana@example.com");
    expect(put.query.get("identifierType")).toBe("email_id");
    expect(put.body).toEqual({
      attributes: {
        FIRSTNAME: "Ana Paula",
        SMS: "+5511988887777",
        COMPANY: "Acme Ltda",
        BIRTHDAY: "1990-04-02",
        SEATS: 20,
        VIP: true,
        PLAN: 2,
        INTERESTS: ["Shoes"],
      },
    });
    expect(res.data.created).toBe(false);
    expect(res.data.summary).toContain("Updated");
  });

  it("creates the contact when the email is new", async () => {
    const routes = [
      ...accountRoutes(state),
      { method: "POST", path: "/contacts", reply: () => ({ status: 201, body: { id: 99 } }) },
    ];
    const { calls } = mockFetch(routes);
    const res = await server.call(
      "brevo_update_contact",
      { first_name: "Novo" },
      asVerified("novo@example.com"),
    );
    expect(res.data).toMatchObject({ created: true, contactId: 99 });
    expect(writes(calls)[0].body).toEqual({
      email: "novo@example.com",
      attributes: { FIRSTNAME: "Novo" },
    });
    expect(writes(calls)[0].body.updateEnabled).toBeUndefined();
  });

  it("refuses to change the email, before any write", async () => {
    const { calls } = mockFetch([...accountRoutes(state), putRoute()]);
    const res = await server.call("brevo_update_contact", {
      attributes: { EMAIL: "other@example.com" },
    });
    expect(err(res).code).toBe("PRECONDITION");
    expect(writes(calls)).toHaveLength(0);
  });

  it("refuses calculated attributes and wrongly typed values", async () => {
    const { calls } = mockFetch([...accountRoutes(state), putRoute()]);
    const calc = await server.call("brevo_update_contact", { attributes: { TOTAL_SPENT: 10 } });
    expect(err(calc).code).toBe("PRECONDITION");
    const date = await server.call("brevo_update_contact", {
      attributes: { BIRTHDAY: "next tuesday" },
    });
    expect(err(date).code).toBe("BAD_INPUT");
    expect(err(date).message).toContain("YYYY-MM-DD");
    const plan = await server.call("brevo_update_contact", { attributes: { PLAN: "Gold" } });
    expect(err(plan).message).toContain("Free, Pro");
    const phone = await server.call("brevo_update_contact", { phone: "91234-5678" });
    expect(err(phone).message).toContain("country code");
    expect(writes(calls)).toHaveLength(0);
  });

  it("lists the available attributes for an unknown name", async () => {
    mockFetch(accountRoutes(state));
    const res = await server.call("brevo_update_contact", { attributes: { shoe_size: "40" } });
    expect(err(res).code).toBe("NOT_FOUND");
    expect(err(res).message).toContain("COMPANY");
  });

  it("asks for something to change", async () => {
    mockFetch(accountRoutes(state));
    expect(err(await server.call("brevo_update_contact", {})).code).toBe("BAD_INPUT");
  });

  it("never replays a PUT that timed out at Brevo (OUTCOME_UNKNOWN)", async () => {
    const { calls } = mockFetch([
      ...accountRoutes(state),
      { method: "PUT", path: /^\/contacts\//, reply: () => ({ status: 502, body: {} }) },
    ]);
    const res = await server.call("brevo_update_contact", { first_name: "X" });
    expect(err(res).code).toBe("OUTCOME_UNKNOWN");
    expect(writes(calls)).toHaveLength(1);
  });
});

describe("brevo_unsubscribe", () => {
  it("blocklists the email and never sends anything else", async () => {
    const { calls } = mockFetch([...accountRoutes(state), putRoute()]);
    const res = await server.call("brevo_unsubscribe", {});
    expect(res.data).toMatchObject({ blocklisted: true, changed: true });
    expect(writes(calls)).toHaveLength(1);
    expect(writes(calls)[0].body).toEqual({ emailBlacklisted: true });
    expect(state.contacts[0].emailBlacklisted).toBe(true);
  });

  it("succeeds without a write when already blocklisted", async () => {
    state.contacts[0].emailBlacklisted = true;
    const { calls } = mockFetch([...accountRoutes(state), putRoute()]);
    const res = await server.call("brevo_unsubscribe", {});
    expect(res.data.changed).toBe(false);
    expect(writes(calls)).toHaveLength(0);
  });

  it("does not create a contact for an unknown email", async () => {
    const { calls } = mockFetch(accountRoutes(state));
    const res = await server.call("brevo_unsubscribe", {}, asVerified("nobody@example.com"));
    expect(res.data.blocklisted).toBe(false);
    expect(writes(calls)).toHaveLength(0);
  });

  it("refuses an anonymous visitor and points to the email's unsubscribe link", async () => {
    const { calls } = mockFetch(accountRoutes(state));
    const res = await server.call("brevo_unsubscribe", { email: "ana@example.com" }, ANONYMOUS);
    expect(err(res).message).toContain("unsubscribe link");
    expect(calls).toHaveLength(0);
  });

  it("takes no argument that could lift a blocklist", () => {
    expect(Object.keys(server.tools.get("brevo_unsubscribe").shape)).toEqual(["email"]);
  });
});
