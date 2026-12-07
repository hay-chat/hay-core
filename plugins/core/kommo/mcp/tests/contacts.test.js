/**
 * kommo_find_contact and kommo_get_contact against a stubbed Kommo: which
 * requests they issue, what they return, and what they refuse.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch, verified, NOBODY } = require("./harness");
const { registerContactTools } = require("../tools/contacts");
const { resetCaches } = require("../lib/kommo");
const F = require("./fixtures");

let server;
beforeEach(() => {
  process.env.KOMMO_API_BASE = "https://acme.kommo.com";
  process.env.KOMMO_ACCESS_TOKEN = "tok";
  resetCaches();
  server = createFakeServer();
  registerContactTools(server);
});

const error = (res) => JSON.parse(res.text);
const writes = (calls) => calls.filter((c) => c.method !== "GET");

describe("kommo_find_contact", () => {
  it("finds the contact by email, leniently, for staff", async () => {
    const { calls } = mockFetch(F.accountRoutes());
    const res = await server.call("kommo_find_contact", { email: " Ana@Acme.com " });
    expect(res.isError).toBe(false);
    expect(calls[0].query.get("query")).toBe("ana@acme.com");
    expect(calls[0].query.get("with")).toBe("leads");
    expect(res.data.contacts).toEqual([
      expect.objectContaining({
        id: F.ANA_ID,
        name: "Ana Lima",
        emails: ["ana@acme.com"],
        phones: ["+55 11 98765-4321"],
        leadCount: 2,
      }),
    ]);
    expect(res.data.summary).toBe("Found Ana Lima in Kommo (2 lead(s)).");
    expect(writes(calls)).toEqual([]);
  });

  it("finds a verified customer by their own phone in another format", async () => {
    const { calls } = mockFetch(F.accountRoutes());
    const res = await server.call(
      "kommo_find_contact",
      { phone: "(11) 98765 4321" },
      verified({ phone: "+5511987654321" }),
    );
    expect(res.isError).toBe(false);
    expect(res.data.contacts[0].id).toBe(F.ANA_ID);
    expect(calls.length).toBeGreaterThanOrEqual(1);
  });

  it("answers found: false when nobody matches", async () => {
    mockFetch(F.accountRoutes());
    const res = await server.call("kommo_find_contact", { email: "new@visitor.com" });
    expect(res.isError).toBe(false);
    expect(res.data.found).toBe(false);
    expect(res.data.summary).toMatch(/kommo_create_lead/);
  });

  it("refuses an unverified caller before any request", async () => {
    const { calls } = mockFetch(F.accountRoutes());
    const res = await server.call("kommo_find_contact", { email: "ana@acme.com" }, NOBODY);
    expect(error(res).code).toBe("PRECONDITION");
    expect(calls).toEqual([]);
  });

  it("refuses a verified customer asking for someone else", async () => {
    const { calls } = mockFetch(F.accountRoutes());
    const res = await server.call(
      "kommo_find_contact",
      { email: "boss@acme.com" },
      verified({ email: "ana@acme.com" }),
    );
    expect(error(res).code).toBe("PRECONDITION");
    expect(calls).toEqual([]);
  });

  it("asks for an email or phone when staff gives neither", async () => {
    mockFetch(F.accountRoutes());
    const res = await server.call("kommo_find_contact", {});
    expect(error(res).code).toBe("BAD_INPUT");
  });
});

describe("kommo_get_contact", () => {
  it("returns the contact and their leads with pipeline, stage and value, open first", async () => {
    const { calls } = mockFetch(F.accountRoutes());
    const res = await server.call(
      "kommo_get_contact",
      { email: "ana@acme.com" },
      verified({ email: "ana@acme.com" }),
    );
    expect(res.isError).toBe(false);
    const leadsCall = calls.find((c) => c.path === "/api/v4/leads");
    expect(leadsCall.query.getAll("filter[id][]")).toEqual(["100", "101"]);
    expect(res.data.contact).toMatchObject({ id: F.ANA_ID, name: "Ana Lima", companyId: 10 });
    expect(res.data.leads).toEqual([
      expect.objectContaining({
        name: "Acme – annual plan",
        status: "open",
        pipeline: "Sales",
        stage: "Initial contact",
        value: "1200 BRL",
      }),
      expect.objectContaining({ name: "Acme – onboarding", status: "won", stage: "Closed - won" }),
    ]);
    expect(res.data.summary).toBe(
      "Ana Lima — 1 open lead: Acme – annual plan (Initial contact, 1200 BRL).",
    );
    expect(writes(calls)).toEqual([]);
  });

  it("opens a contact by id for staff only", async () => {
    mockFetch(F.accountRoutes());
    const res = await server.call("kommo_get_contact", { contact_id: "3" });
    expect(res.data.contact.name).toBe("Bob Boss");

    const asCustomer = await server.call(
      "kommo_get_contact",
      { contact_id: 3 },
      verified({ email: "ana@acme.com" }),
    );
    // The id is ignored for a customer: their own record is returned.
    expect(asCustomer.data.contact.name).toBe("Ana Lima");
  });

  it("returns NOT_FOUND with the next step when nobody matches", async () => {
    mockFetch(F.accountRoutes());
    const res = await server.call("kommo_get_contact", { phone: "+1 415 555 0000" });
    expect(error(res).code).toBe("NOT_FOUND");
    expect(error(res).message).toMatch(/kommo_create_lead/);
  });

  it("returns NOT_FOUND for an unknown contact id", async () => {
    mockFetch(F.accountRoutes());
    const res = await server.call("kommo_get_contact", { contact_id: 999 });
    expect(error(res).code).toBe("NOT_FOUND");
  });

  it("maps an expired token to AUTH_FAILED", async () => {
    mockFetch([
      {
        path: "/api/v4/contacts",
        reply: () => ({ status: 401, body: { title: "Unauthorized", status: 401 } }),
      },
    ]);
    const res = await server.call("kommo_get_contact", { email: "ana@acme.com" });
    expect(error(res).code).toBe("AUTH_FAILED");
    expect(error(res).message).toMatch(/long-lived token/);
  });
});
