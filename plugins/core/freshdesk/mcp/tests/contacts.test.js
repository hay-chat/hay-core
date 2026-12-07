import { createRequire } from "node:module";
import { describe, it, expect, beforeEach } from "vitest";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch, asVerified, AS_STAFF, ANONYMOUS, ANA } = require("./harness");
const { registerContactTools } = require("../tools/contacts");

let server;
beforeEach(() => {
  server = createFakeServer();
  registerContactTools(server);
});

const ticketsRoute = {
  path: "/tickets",
  reply: () => [
    {
      id: 42,
      subject: "Mug arrived broken",
      status: 3,
      priority: 3,
      created_at: "a",
      updated_at: "b",
    },
  ],
};

describe("freshdesk_find_contact", () => {
  it("returns the verified customer's contact and recent tickets", async () => {
    const { calls } = mockFetch([
      {
        path: "/contacts",
        reply: ({ query }) => (query.get("email") === "ana@example.com" ? [ANA] : []),
      },
      ticketsRoute,
    ]);
    const res = await server.call("freshdesk_find_contact", { email: "Ana@Example.com " });
    expect(res.isError).toBe(false);
    expect(res.data.contact).toMatchObject({
      id: 501,
      name: "Ana Souza",
      email: "ana@example.com",
    });
    expect(res.data.recentTickets).toEqual([
      expect.objectContaining({ id: 42, status: "pending", priority: "high" }),
    ]);
    const list = calls.find((c) => c.path === "/tickets");
    expect(list.query.get("requester_id")).toBe("501");
    expect(list.query.get("order_by")).toBe("updated_at");
    expect(list.query.get("updated_since")).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  });

  it("finds by phone, trying the number as typed and digits only on phone and mobile", async () => {
    const { calls } = mockFetch([
      {
        path: "/contacts",
        reply: ({ query }) => (query.get("mobile") === "5511912345678" ? [ANA] : []),
      },
      ticketsRoute,
    ]);
    const res = await server.call(
      "freshdesk_find_contact",
      { phone: "+55 (11) 91234-5678" },
      AS_STAFF,
    );
    expect(res.data.contact.id).toBe(501);
    const lookups = calls.filter((c) => c.path === "/contacts").map((c) => c.url.search);
    expect(lookups).toHaveLength(4);
  });

  it("says found=false when nobody matches, without listing tickets", async () => {
    const { calls } = mockFetch([{ path: "/contacts", reply: () => [] }]);
    const res = await server.call(
      "freshdesk_find_contact",
      { email: "nobody@example.com" },
      AS_STAFF,
    );
    expect(res.data.found).toBe(false);
    expect(calls.some((c) => c.path === "/tickets")).toBe(false);
  });

  it("returns the candidates when several contacts match", async () => {
    mockFetch([{ path: "/contacts", reply: () => [ANA, { ...ANA, id: 502, name: "Ana S." }] }]);
    const res = await server.call(
      "freshdesk_find_contact",
      { phone: "+55 11 91234-5678" },
      AS_STAFF,
    );
    expect(res.data.multiple).toBe(true);
    expect(res.data.contacts.map((c) => c.id)).toEqual([501, 502]);
  });

  it("refuses when nobody is verified, before calling Freshdesk", async () => {
    const { calls } = mockFetch([]);
    const res = await server.call(
      "freshdesk_find_contact",
      { email: "ana@example.com" },
      ANONYMOUS,
    );
    expect(res.error.code).toBe("PRECONDITION");
    expect(res.text).toMatch(/not verified/);
    expect(calls).toHaveLength(0);
  });

  it("refuses another person's email", async () => {
    const { calls } = mockFetch([]);
    const res = await server.call(
      "freshdesk_find_contact",
      { email: "bruno@example.com" },
      asVerified("ana@example.com"),
    );
    expect(res.text).toMatch(/not the verified customer/);
    expect(calls).toHaveLength(0);
  });

  it("asks staff for an email or phone", async () => {
    const res = await server.call("freshdesk_find_contact", {}, AS_STAFF);
    expect(res.error.code).toBe("BAD_INPUT");
  });

  it("reports a revoked key as AUTH_FAILED", async () => {
    mockFetch([{ path: "/contacts", reply: () => ({ status: 401, body: {} }) }]);
    const res = await server.call("freshdesk_find_contact", { email: "ana@example.com" });
    expect(res.error.code).toBe("AUTH_FAILED");
  });
});
