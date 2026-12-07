/**
 * zoho_crm_get_customer and zoho_crm_update_contact against a stubbed Zoho CRM:
 * which requests they issue, what they return, and what they refuse.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch, verified, NOBODY } = require("./harness");
const { registerCustomerTools } = require("../tools/customers");
const { resetCaches } = require("../lib/zoho");
const F = require("./fixtures");

let server;
beforeEach(() => {
  process.env.ZOHO_CRM_API_DOMAIN = "https://www.zohoapis.com";
  process.env.ZOHO_CRM_ACCESS_TOKEN = "tok";
  resetCaches();
  server = createFakeServer();
  registerCustomerTools(server);
});

const error = (res) => JSON.parse(res.text);
const writes = (calls) => calls.filter((c) => c.method !== "GET");

describe("zoho_crm_get_customer", () => {
  it("returns the contact and their deals for staff, searching contacts and leads", async () => {
    const { calls } = mockFetch(F.accountRoutes());
    const res = await server.call("zoho_crm_get_customer", { email: " Ana@Acme.com " });

    expect(res.isError).toBe(false);
    const search = calls.find((c) => c.path === "/crm/v8/Contacts/search");
    expect(search.query.get("email")).toBe("ana@acme.com");
    expect(search.query.get("fields")).toContain("Account_Name");
    expect(calls.some((c) => c.path === "/crm/v8/Leads/search")).toBe(true);
    expect(res.data.customer).toEqual({
      id: F.CONTACT_ID,
      type: "contact",
      name: "Ana Lima",
      email: "ana@acme.com",
      phone: "+55 11 98765-4321",
      jobTitle: "Head of Operations",
      company: "Acme Ltd",
      accountId: F.ACCOUNT_ID,
      address: "São Paulo, Brazil",
      owner: "Patricia Boyle",
    });
    expect(res.data.deals).toEqual([
      {
        id: F.DEAL_ID,
        name: "Acme – annual plan",
        stage: "Qualification",
        pipeline: "Standard (Standard)",
        open: true,
        amount: 1200,
        closingDate: "2027-01-15",
        account: "Acme Ltd",
        owner: "Patricia Boyle",
      },
    ]);
    expect(res.data.recentNotes).toBeUndefined();
    expect(res.data.summary).toBe(
      "Ana Lima is a Zoho CRM contact at Acme Ltd — 1 open deal: Acme – annual plan (Qualification, 1200).",
    );
    expect(writes(calls)).toEqual([]);
  });

  it("finds a verified customer by their own phone however it is formatted", async () => {
    mockFetch(F.accountRoutes());
    const res = await server.call(
      "zoho_crm_get_customer",
      { phone: "(11) 98765 4321" },
      verified({ phone: "+5511987654321" }),
    );
    expect(res.isError).toBe(false);
    expect(res.data.customer.id).toBe(F.CONTACT_ID);
  });

  it("returns a lead (no deals) when the customer is not a contact yet, with notes when asked", async () => {
    const { calls } = mockFetch(
      F.accountRoutes({
        contacts: [],
        leads: [F.lead()],
        notes: [
          {
            id: "n1",
            Note_Title: "Asked",
            Note_Content: "Wants   20 seats",
            Created_Time: "2026-12-01T09:00:00+00:00",
          },
        ],
      }),
    );
    const res = await server.call(
      "zoho_crm_get_customer",
      { email: "bruno@beta.io", include_notes: true },
      verified({ email: "bruno@beta.io" }),
    );
    expect(res.data.customer).toMatchObject({
      type: "lead",
      name: "Bruno Costa",
      company: "Beta Lda",
      leadStatus: "Contacted",
    });
    expect(res.data.deals).toBeUndefined();
    expect(res.data.recentNotes).toEqual([
      { createdAt: "2026-12-01T09:00:00+00:00", title: "Asked", text: "Wants 20 seats" },
    ]);
    expect(res.data.next).toMatch(/lead, not a contact yet/);
    expect(calls.some((c) => /Deals$/.test(c.path))).toBe(false);
    expect(calls.some((c) => c.path === `/crm/v8/Leads/${F.LEAD_ID}/Notes`)).toBe(true);
  });

  it("refuses an unverified caller before any request", async () => {
    const { calls } = mockFetch(F.accountRoutes());
    const res = await server.call("zoho_crm_get_customer", { email: "ana@acme.com" }, NOBODY);
    expect(res.isError).toBe(true);
    expect(error(res).code).toBe("PRECONDITION");
    expect(error(res).message).toMatch(/not verified/);
    expect(calls).toEqual([]);
  });

  it("refuses a verified customer asking about someone else's email", async () => {
    const { calls } = mockFetch(F.accountRoutes());
    const res = await server.call(
      "zoho_crm_get_customer",
      { email: "ana@acme.com" },
      verified({ email: "bruno@beta.io" }),
    );
    expect(error(res).code).toBe("PRECONDITION");
    expect(calls).toEqual([]);
  });

  it("ignores a record_id from a customer: only their own email is searched", async () => {
    const { calls } = mockFetch(F.accountRoutes({ contacts: [F.contact()] }));
    const res = await server.call(
      "zoho_crm_get_customer",
      { record_id: F.CONTACT_ID },
      verified({ email: "nobody@else.com" }),
    );
    expect(error(res).code).toBe("NOT_FOUND");
    expect(calls.some((c) => c.path === `/crm/v8/Contacts/${F.CONTACT_ID}`)).toBe(false);
  });

  it("opens a record by id for staff", async () => {
    const { calls } = mockFetch(F.accountRoutes());
    const res = await server.call("zoho_crm_get_customer", { record_id: F.CONTACT_ID });
    expect(res.data.customer.id).toBe(F.CONTACT_ID);
    expect(calls[0].path).toBe(`/crm/v8/Contacts/${F.CONTACT_ID}`);
  });

  it("says NOT_FOUND with the next step when nobody matches", async () => {
    mockFetch(F.accountRoutes({ contacts: [] }));
    const res = await server.call("zoho_crm_get_customer", { email: "new@visitor.com" });
    expect(error(res).code).toBe("NOT_FOUND");
    expect(error(res).message).toMatch(/zoho_crm_create_lead/);
  });

  it("asks for an email or phone when staff gives nothing", async () => {
    const res = await server.call("zoho_crm_get_customer", {});
    expect(error(res).code).toBe("BAD_INPUT");
  });

  it("maps an expired token to AUTH_FAILED", async () => {
    mockFetch([
      {
        path: /.*/,
        reply: () => ({
          status: 401,
          body: { code: "INVALID_TOKEN", message: "invalid oauth token", status: "error" },
        }),
      },
    ]);
    const res = await server.call("zoho_crm_get_customer", { email: "ana@acme.com" });
    expect(error(res).code).toBe("AUTH_FAILED");
  });
});

describe("zoho_crm_update_contact", () => {
  it("updates only the changed fields of the verified customer's contact", async () => {
    const { calls } = mockFetch(F.accountRoutes());
    const res = await server.call(
      "zoho_crm_update_contact",
      {
        email: "ana@acme.com",
        new_phone: "+55 11 91234-0000",
        city: "Campinas",
        job_title: "head of operations",
      },
      verified({ email: "ana@acme.com" }),
    );
    expect(res.isError).toBe(false);
    const put = writes(calls);
    expect(put).toHaveLength(1);
    expect(put[0].method).toBe("PUT");
    expect(put[0].path).toBe(`/crm/v8/Contacts/${F.CONTACT_ID}`);
    expect(put[0].body).toEqual({
      data: [{ Phone: "+55 11 91234-0000", Mailing_City: "Campinas" }],
    });
    expect(res.data.summary).toBe("Updated Ana Lima's phone, address in Zoho CRM.");
  });

  it("keeps the old email as secondary when the email changes", async () => {
    const { calls } = mockFetch(F.accountRoutes());
    await server.call("zoho_crm_update_contact", {
      email: "ana@acme.com",
      new_email: "Ana@NewCo.com",
    });
    expect(writes(calls)[0].body.data[0]).toEqual({
      Email: "ana@newco.com",
      Secondary_Email: "ana@acme.com",
    });
  });

  it("links an existing account, or creates it, when the company changes", async () => {
    const { calls } = mockFetch(F.accountRoutes());
    const res = await server.call("zoho_crm_update_contact", {
      email: "ana@acme.com",
      company: "NewCo (Brasil)",
    });
    const search = calls.find((c) => c.path === "/crm/v8/Accounts/search");
    expect(search.query.get("criteria")).toBe("(Account_Name:equals:NewCo \\(Brasil\\))");
    const [createAccount, put] = writes(calls);
    expect(createAccount.body).toEqual({ data: [{ Account_Name: "NewCo (Brasil)" }] });
    expect(put.body).toEqual({ data: [{ Account_Name: { id: "4876876000000009002" } }] });
    expect(res.data.customer.company).toBe("NewCo (Brasil)");
  });

  it("writes a lead's own fields (Company, Designation, Street…)", async () => {
    const { calls } = mockFetch(F.accountRoutes({ contacts: [], leads: [F.lead()] }));
    await server.call("zoho_crm_update_contact", {
      email: "bruno@beta.io",
      name: "Bruno Almeida Costa",
      company: "Gamma",
      job_title: "CTO",
      zip: "1000-001",
    });
    const put = writes(calls)[0];
    expect(put.path).toBe(`/crm/v8/Leads/${F.LEAD_ID}`);
    expect(put.body.data[0]).toEqual({
      First_Name: "Bruno Almeida",
      Last_Name: "Costa",
      Company: "Gamma",
      Designation: "CTO",
      Zip_Code: "1000-001",
    });
  });

  it("changes nothing when the details are already there", async () => {
    const { calls } = mockFetch(F.accountRoutes());
    const res = await server.call("zoho_crm_update_contact", {
      email: "ana@acme.com",
      new_phone: "+5511987654321",
    });
    expect(res.data.updated).toBe(false);
    expect(writes(calls)).toEqual([]);
  });

  it("refuses an unverified caller and never writes", async () => {
    const { calls } = mockFetch(F.accountRoutes());
    const res = await server.call(
      "zoho_crm_update_contact",
      { email: "ana@acme.com", city: "Rio" },
      NOBODY,
    );
    expect(error(res).code).toBe("PRECONDITION");
    expect(writes(calls)).toEqual([]);
  });

  it("refuses a bad phone before any request", async () => {
    const { calls } = mockFetch(F.accountRoutes());
    const res = await server.call("zoho_crm_update_contact", {
      email: "ana@acme.com",
      new_phone: "123",
    });
    expect(error(res).code).toBe("BAD_INPUT");
    expect(calls).toEqual([]);
  });

  it("says NOT_FOUND when there is nobody to update", async () => {
    const { calls } = mockFetch(F.accountRoutes({ contacts: [] }));
    const res = await server.call("zoho_crm_update_contact", { email: "x@y.com", city: "Rio" });
    expect(error(res).code).toBe("NOT_FOUND");
    expect(writes(calls)).toEqual([]);
  });

  it("passes a Zoho refusal through with the field it names", async () => {
    mockFetch(
      F.accountRoutes({
        extra: [
          {
            method: "PUT",
            path: /Contacts/,
            reply: () => ({
              status: 400,
              body: {
                data: [
                  {
                    code: "INVALID_DATA",
                    details: { api_name: "Mailing_Zip" },
                    message: "invalid data",
                    status: "error",
                  },
                ],
              },
            }),
          },
        ],
      }),
    );
    const res = await server.call("zoho_crm_update_contact", {
      email: "ana@acme.com",
      zip: "00000-000",
    });
    expect(error(res).code).toBe("BAD_INPUT");
    expect(error(res).message).toMatch(/field Mailing_Zip/);
  });
});
