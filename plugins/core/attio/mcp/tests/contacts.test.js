/**
 * attio_get_contact and attio_save_contact against a stubbed Attio: which
 * requests they issue, what they return, and what they refuse.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch, verified, NOBODY } = require("./harness");
const { registerContactTools } = require("../tools/contacts");
const { resetCaches } = require("../lib/attio");
const F = require("./fixtures");

let server;
beforeEach(() => {
  process.env.ATTIO_ACCESS_TOKEN = "tok";
  delete process.env.ATTIO_DEFAULT_OWNER_EMAIL;
  resetCaches();
  server = createFakeServer();
  registerContactTools(server);
});

const error = (res) => JSON.parse(res.text);
const writes = (calls) => calls.filter((c) => c.method !== "GET" && !c.path.endsWith("/query"));

describe("attio_get_contact", () => {
  it("returns the person, company, deals and lists for staff", async () => {
    const { calls } = mockFetch(
      F.routes([], {
        entries: [{ list_id: F.LIST_ID, list_api_slug: "inbound_leads", entry_id: "e1" }],
      }),
    );
    const res = await server.call("attio_get_contact", { email: " Ana@Acme.com " });

    expect(res.isError).toBe(false);
    expect(calls[0]).toMatchObject({ method: "POST", path: "/v2/objects/people/records/query" });
    expect(calls[0].body).toEqual({ filter: { email_addresses: "ana@acme.com" }, limit: 10 });
    expect(calls[0].init.headers.Authorization).toBe("Bearer tok");
    expect(res.data.person).toMatchObject({
      id: F.PERSON_ID,
      name: "Ana Lima",
      emails: ["ana@acme.com"],
      phones: ["+5511987654321"],
      companyId: F.COMPANY_ID,
    });
    expect(res.data.company).toMatchObject({ name: "Acme Ltd", domains: ["acme.com"] });
    expect(res.data.deals).toEqual([
      expect.objectContaining({
        name: "Acme – annual plan",
        stage: "In Progress",
        open: true,
        value: "1200 USD",
      }),
    ]);
    expect(res.data.lists).toEqual(["inbound_leads"]);
    expect(res.data.summary).toBe(
      "Ana Lima (Acme Ltd) — 1 open deal: Acme – annual plan (In Progress, 1200 USD) — on lists: inbound_leads.",
    );
    expect(writes(calls)).toEqual([]);
  });

  it("finds a verified customer by their own phone however it is formatted", async () => {
    const { calls } = mockFetch(F.routes());
    const res = await server.call(
      "attio_get_contact",
      { phone: "(11) 98765 4321" },
      verified({ phone: "+5511987654321" }),
    );
    expect(res.isError).toBe(false);
    expect(res.data.person.id).toBe(F.PERSON_ID);
    expect(calls[0].body.filter).toEqual({
      phone_numbers: { phone_number: { $ends_with: "87654321" } },
    });
  });

  it("refuses a verified customer asking for someone else's contact, before any request", async () => {
    const { calls } = mockFetch(F.routes());
    const res = await server.call(
      "attio_get_contact",
      { email: "boss@acme.com" },
      verified({ email: "ana@acme.com" }),
    );
    expect(error(res).code).toBe("PRECONDITION");
    expect(calls).toEqual([]);
  });

  it("refuses an unverified caller and points at lead capture", async () => {
    const { calls } = mockFetch(F.routes());
    const res = await server.call("attio_get_contact", { email: "ana@acme.com" }, NOBODY);
    expect(error(res).code).toBe("PRECONDITION");
    expect(error(res).message).toMatch(/attio_add_to_list/);
    expect(calls).toEqual([]);
  });

  it("ignores a record id from a customer", async () => {
    mockFetch(F.routes());
    const res = await server.call(
      "attio_get_contact",
      { record_id: F.PERSON_ID },
      verified({ email: "someone@else.com" }),
    );
    expect(error(res).code).toBe("NOT_FOUND");
  });

  it("says how to add a person nobody has", async () => {
    mockFetch(F.routes());
    const res = await server.call("attio_get_contact", { email: "new@visitor.com" });
    expect(error(res).code).toBe("NOT_FOUND");
    expect(error(res).message).toMatch(/attio_save_contact/);
  });

  it("still answers when Deals is not activated in the workspace", async () => {
    mockFetch(
      F.routes([
        {
          method: "POST",
          path: "/v2/objects/deals/records/query",
          reply: () => ({
            status: 404,
            body: {
              status_code: 404,
              type: "invalid_request_error",
              code: "not_found",
              message: 'Object with slug/ID "deals" not found.',
            },
          }),
        },
      ]),
    );
    const res = await server.call("attio_get_contact", { email: "ana@acme.com" });
    expect(res.isError).toBe(false);
    expect(res.data.deals).toEqual([]);
    expect(res.data.note).toMatch(/not activated/);
  });

  it("asks for an email or phone when staff give nothing", async () => {
    mockFetch(F.routes());
    const res = await server.call("attio_get_contact", {});
    expect(error(res).code).toBe("BAD_INPUT");
  });

  it("passes a revoked token on as AUTH_FAILED", async () => {
    mockFetch([
      {
        method: "POST",
        path: "/v2/objects/people/records/query",
        reply: () => ({
          status: 401,
          body: {
            status_code: 401,
            type: "auth_error",
            code: "unauthorized",
            message: "Invalid token",
          },
        }),
      },
    ]);
    const res = await server.call("attio_get_contact", { email: "ana@acme.com" });
    expect(error(res)).toMatchObject({ code: "AUTH_FAILED", retryable: false });
    expect(error(res).message).toMatch(/reconnect Attio/);
  });
});

describe("attio_save_contact", () => {
  it("creates a new person with their company, asserting on the email", async () => {
    const { calls } = mockFetch(
      F.routes([
        {
          method: "PUT",
          path: "/v2/objects/companies/records",
          reply: ({ body }) =>
            F.ok(F.company({ id: "c-new", name: body.data.values.name, domains: ["new.io"] })),
        },
        {
          method: "PUT",
          path: "/v2/objects/people/records",
          reply: () =>
            F.ok(
              F.person({ id: "p-new", name: "Bo Silva", emails: ["bo@new.io"], companyId: null }),
            ),
        },
        {
          method: "PATCH",
          path: "/v2/objects/people/records/p-new",
          reply: () =>
            F.ok(
              F.person({
                id: "p-new",
                name: "Bo Silva",
                emails: ["bo@new.io"],
                companyId: "c-new",
              }),
            ),
        },
      ]),
    );
    const res = await server.call(
      "attio_save_contact",
      {
        email: "bo@new.io",
        phone: "+351 912 345 678",
        name: "Bo Silva",
        company_domain: "https://www.new.io/about",
        company_name: "New Co",
      },
      NOBODY,
    );
    expect(res.isError).toBe(false);
    const w = writes(calls);
    expect(w.map((c) => [c.method, c.path, Object.fromEntries(c.query)])).toEqual([
      ["PUT", "/v2/objects/companies/records", { matching_attribute: "domains" }],
      ["PUT", "/v2/objects/people/records", { matching_attribute: "email_addresses" }],
      ["PATCH", "/v2/objects/people/records/p-new", {}],
    ]);
    expect(w[0].body).toEqual({ data: { values: { domains: ["new.io"], name: "New Co" } } });
    expect(w[1].body).toEqual({
      data: {
        values: {
          name: { first_name: "Bo", last_name: "Silva", full_name: "Bo Silva" },
          email_addresses: ["bo@new.io"],
          phone_numbers: ["+351912345678"],
        },
      },
    });
    expect(w[2].body).toEqual({
      data: { values: { company: [{ target_object: "companies", target_record_id: "c-new" }] } },
    });
    // An unverified caller only hears that the details were passed on.
    expect(res.data).toEqual({
      saved: true,
      summary: "Passed the contact details to the team in Attio.",
    });
  });

  it("asks for the name, and for a phone's country, before creating anything", async () => {
    const { calls } = mockFetch(F.routes());
    const noName = await server.call("attio_save_contact", { email: "bo@new.io" });
    expect(error(noName)).toMatchObject({ code: "BAD_INPUT", details: { field: "name" } });
    const localPhone = await server.call("attio_save_contact", {
      phone: "912 345 678",
      name: "Bo",
    });
    expect(error(localPhone)).toMatchObject({ code: "BAD_INPUT", details: { field: "phone" } });
    expect(error(localPhone).message).toMatch(/country code/);
    expect(writes(calls)).toEqual([]);
  });

  it("accepts a local phone with phone_country", async () => {
    const { calls } = mockFetch(
      F.routes([
        {
          method: "POST",
          path: "/v2/objects/people/records",
          reply: () => F.ok(F.person({ id: "p-new", name: "Bo", emails: [], phones: [] })),
        },
      ]),
    );
    const res = await server.call("attio_save_contact", {
      phone: "(11) 91234-5678",
      phone_country: "br",
      name: "Bo",
    });
    expect(res.isError).toBe(false);
    expect(writes(calls)[0].body.data.values.phone_numbers).toEqual([
      { original_phone_number: "(11) 91234-5678", country_code: "BR" },
    ]);
  });

  it("adds a phone to the verified customer's record without removing the others", async () => {
    const { calls } = mockFetch(
      F.routes([
        {
          method: "PATCH",
          path: `/v2/objects/people/records/${F.PERSON_ID}`,
          reply: () => F.ok(F.person({ phones: ["+5511987654321", "+5521999990000"] })),
        },
      ]),
    );
    const res = await server.call(
      "attio_save_contact",
      { email: "ana@acme.com", new_phone: "+55 21 99999-0000", job_title: "COO" },
      verified({ email: "ana@acme.com" }),
    );
    expect(res.isError).toBe(false);
    expect(writes(calls)).toHaveLength(1);
    expect(writes(calls)[0].body).toEqual({
      data: { values: { phone_numbers: ["+5521999990000"], job_title: "COO" } },
    });
    expect(res.data.summary).toBe("Updated Ana Lima's phone, job title in Attio.");
  });

  it("changes nothing when the details are already there", async () => {
    const { calls } = mockFetch(F.routes());
    const res = await server.call("attio_save_contact", {
      email: "ana@acme.com",
      name: "ana lima",
      new_phone: "+55 11 98765-4321",
      company_domain: "acme.com",
    });
    expect(res.data.updated).toBe(false);
    expect(writes(calls)).toEqual([]);
  });

  it("never changes an existing person for an unverified caller: a labelled note, same answer", async () => {
    const noteRoute = {
      method: "POST",
      path: "/v2/notes",
      reply: () => F.ok({ id: { note_id: "n1" } }),
    };
    const { calls } = mockFetch(F.routes([noteRoute]));
    const res = await server.call(
      "attio_save_contact",
      { email: "ana@acme.com", name: "Someone Else", new_email: "attacker@evil.io" },
      NOBODY,
    );
    expect(res.data).toEqual({
      saved: true,
      summary: "Passed the contact details to the team in Attio.",
    });
    expect(res.text).not.toMatch(/Ana|98765/);
    const w = writes(calls);
    expect(w.map((c) => [c.method, c.path])).toEqual([["POST", "/v2/notes"]]);
    expect(w[0].body.data).toMatchObject({
      parent_object: "people",
      parent_record_id: F.PERSON_ID,
    });
    expect(w[0].body.data.content).toMatch(/^\[Unverified chat input/);
    expect(w[0].body.data.content).toMatch(/New email: attacker@evil.io/);
  });

  it("asks an unverified caller for the name and phone country whether or not the person exists", async () => {
    const { calls } = mockFetch(F.routes());
    for (const email of ["ana@acme.com", "nobody@new.io"]) {
      const res = await server.call("attio_save_contact", { email }, NOBODY);
      expect(error(res)).toMatchObject({ code: "BAD_INPUT", details: { field: "name" } });
    }
    for (const phone of ["11 98765-4321", "11 91111-2222"]) {
      const res = await server.call("attio_save_contact", { phone, name: "X" }, NOBODY);
      expect(error(res)).toMatchObject({ code: "BAD_INPUT", details: { field: "phone" } });
    }
    expect(calls).toEqual([]);
  });

  it("refuses a free email provider as the company", async () => {
    const { calls } = mockFetch(F.routes());
    const res = await server.call("attio_save_contact", {
      email: "ana@acme.com",
      company_domain: "gmail.com",
    });
    expect(error(res)).toMatchObject({ code: "BAD_INPUT", details: { field: "company_domain" } });
    expect(calls).toEqual([]);
  });

  it("reports a failed save as OUTCOME_UNKNOWN", async () => {
    mockFetch(
      F.routes([
        {
          method: "PUT",
          path: "/v2/objects/people/records",
          reply: () => ({ status: 503, body: { status_code: 503, message: "unavailable" } }),
        },
      ]),
    );
    const res = await server.call("attio_save_contact", { email: "bo@new.io", name: "Bo" });
    expect(error(res).code).toBe("OUTCOME_UNKNOWN");
  });
});
