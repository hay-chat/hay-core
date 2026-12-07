import { createRequire } from "node:module";
import { describe, it, expect, beforeEach } from "vitest";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch, asVerified, AS_STAFF, ANONYMOUS, ANA } = require("./harness");
const { registerCustomerTools } = require("../tools/customers");

let server;
beforeEach(() => {
  server = createFakeServer();
  registerCustomerTools(server);
});

const personRoute = (people) => ({ path: "/persons", reply: () => people });
const ticketsRoute = (tickets) => ({
  path: "/tickets",
  reply: ({ query }) => {
    expect(query.get("$filter")).toBe("clients/any(client: client/id eq '501')");
    expect(query.get("$select")).toContain("subject");
    expect(query.get("$orderby")).toBe("lastUpdate desc");
    return tickets;
  },
});

describe("movidesk_find_customer", () => {
  it("returns the verified customer with their recent tickets", async () => {
    const { calls } = mockFetch([
      personRoute([ANA]),
      ticketsRoute([
        {
          id: 42,
          subject: "Caneca",
          status: "Novo",
          baseStatus: "New",
          createdDate: "t1",
          lastUpdate: "t2",
        },
      ]),
    ]);
    const res = await server.call("movidesk_find_customer", {});
    expect(res.isError).toBe(false);
    expect(calls[0].query.get("$filter")).toBe("Emails/any(e: e/email eq 'ana@example.com')");
    expect(res.data.customer).toEqual({
      id: "501",
      name: "Ana Souza",
      emails: ["ana@example.com"],
      phones: ["+55 11 91234-5678"],
      organizations: ["Acme Ltda"],
      active: true,
    });
    expect(res.data.recentTickets).toEqual([
      { id: 42, subject: "Caneca", status: "new", createdAt: "t1", updatedAt: "t2" },
    ]);
  });

  it("lets staff look anyone up, quoting the email safely in the filter", async () => {
    const { calls } = mockFetch([personRoute([])]);
    const res = await server.call("movidesk_find_customer", { email: " O'Neil@x.com " }, AS_STAFF);
    expect(res.data.found).toBe(false);
    expect(calls[0].query.get("$filter")).toBe("Emails/any(e: e/email eq 'o''neil@x.com')");
  });

  it("never returns an agent who shares the email", async () => {
    mockFetch([personRoute([{ ...ANA, id: "9", profileType: 1 }])]);
    const res = await server.call("movidesk_find_customer", { email: "ana@example.com" }, AS_STAFF);
    expect(res.data.found).toBe(false);
  });

  it("refuses an unverified visitor before any request", async () => {
    const { calls } = mockFetch([]);
    const res = await server.call(
      "movidesk_find_customer",
      { email: "ana@example.com" },
      ANONYMOUS,
    );
    expect(res.error.code).toBe("PRECONDITION");
    expect(calls).toHaveLength(0);
  });

  it("refuses a verified customer asking about someone else", async () => {
    const { calls } = mockFetch([]);
    const res = await server.call("movidesk_find_customer", { email: "bob@example.com" });
    expect(res.error.code).toBe("PRECONDITION");
    expect(calls).toHaveLength(0);
  });

  it("explains that a phone-only verified customer cannot be looked up", async () => {
    const res = await server.call(
      "movidesk_find_customer",
      {},
      asVerified(null, "+55 11 91234-5678"),
    );
    expect(res.error.code).toBe("PRECONDITION");
    expect(res.error.message).toMatch(/by email/);
  });

  it("maps a rejected key to AUTH_FAILED", async () => {
    mockFetch([{ path: "/persons", reply: () => ({ status: 401, body: "" }) }]);
    const res = await server.call("movidesk_find_customer", {});
    expect(res.error.code).toBe("AUTH_FAILED");
  });

  it("reports rate limiting", async () => {
    mockFetch([
      {
        path: "/persons",
        reply: () => ({ status: 429, body: "", headers: { "retry-after": "60" } }),
      },
    ]);
    const res = await server.call("movidesk_find_customer", {});
    expect(res.error.code).toBe("RATE_LIMITED");
  });
});
