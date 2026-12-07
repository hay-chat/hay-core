/**
 * zoho_crm_create_lead: creates a lead for a new visitor, and never duplicates
 * or exposes an existing contact or lead.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch, verified, NOBODY } = require("./harness");
const { registerLeadTools } = require("../tools/leads");
const { resetCaches } = require("../lib/zoho");
const F = require("./fixtures");

let server;
beforeEach(() => {
  process.env.ZOHO_CRM_API_DOMAIN = "https://www.zohoapis.com";
  process.env.ZOHO_CRM_ACCESS_TOKEN = "tok";
  resetCaches();
  server = createFakeServer();
  registerLeadTools(server);
});
afterEach(() => {
  delete process.env.ZOHO_CRM_LEAD_SOURCE;
});

const error = (res) => JSON.parse(res.text);
const writes = (calls) => calls.filter((c) => c.method !== "GET");

describe("zoho_crm_create_lead", () => {
  it("creates a lead for a new visitor, with the configured lead source", async () => {
    process.env.ZOHO_CRM_LEAD_SOURCE = "Chat";
    const { calls } = mockFetch(F.accountRoutes({ contacts: [] }));
    const res = await server.call(
      "zoho_crm_create_lead",
      {
        email: " Carla@Delta.com ",
        name: "Carla Dias",
        company: "Delta SA",
        summary: "Wants a demo for 15 agents next week.",
      },
      NOBODY,
    );
    expect(res.isError).toBe(false);
    const [post] = writes(calls);
    expect(post.path).toBe("/crm/v8/Leads");
    expect(post.body).toEqual({
      data: [
        {
          First_Name: "Carla",
          Last_Name: "Dias",
          Email: "carla@delta.com",
          Company: "Delta SA",
          Lead_Source: "Chat",
          Description:
            "[Unverified chat input: written in a chat whose sender was not verified as this contact. Check before acting on it.]\n\nWants a demo for 15 agents next week.",
        },
      ],
    });
    // An unverified visitor only hears that the request was passed on.
    expect(res.data).toEqual({
      passedOn: true,
      summary: "Passed the request to the sales team in Zoho CRM. They will follow up.",
    });
  });

  it("creates and shows a lead for a verified customer who is not in the CRM", async () => {
    const { calls } = mockFetch(F.accountRoutes({ contacts: [] }));
    const res = await server.call(
      "zoho_crm_create_lead",
      { email: "carla@delta.com", name: "Carla Dias", company: "Delta SA", summary: "Demo" },
      verified({ email: "carla@delta.com" }),
    );
    expect(writes(calls)[0].body.data[0].Description).toBe("Demo");
    expect(res.data.created).toBe(true);
    expect(res.data.lead).toMatchObject({
      id: "4876876000000009001",
      type: "lead",
      name: "Carla Dias",
    });
    expect(res.data.summary).toBe(
      "Created a Zoho CRM lead for Carla Dias (Delta SA). The sales team will follow up.",
    );
  });

  it("uses the email as last name when the visitor gives no name", async () => {
    const { calls } = mockFetch(F.accountRoutes({ contacts: [] }));
    await server.call(
      "zoho_crm_create_lead",
      { phone: "+44 20 7946 0958", summary: "Pricing?" },
      NOBODY,
    );
    expect(writes(calls)[0].body.data[0]).toEqual({
      Last_Name: "+44 20 7946 0958",
      Phone: "+44 20 7946 0958",
      Description:
        "[Unverified chat input: written in a chat whose sender was not verified as this contact. Check before acting on it.]\n\nPricing?",
    });
  });

  it("adds a note to an existing contact instead of duplicating it, without exposing it", async () => {
    const { calls } = mockFetch(F.accountRoutes());
    const res = await server.call(
      "zoho_crm_create_lead",
      { email: "ana@acme.com", name: "Someone Else", summary: "Wants 5 more seats." },
      NOBODY,
    );
    const [note] = writes(calls);
    expect(note.path).toBe("/crm/v8/Notes");
    expect(note.body).toEqual({
      data: [
        {
          Parent_Id: { module: { api_name: "Contacts" }, id: F.CONTACT_ID },
          Note_Title: "Chat request",
          Note_Content:
            "[Unverified chat input: written in a chat whose sender was not verified as this contact. Check before acting on it.]\n\nWants 5 more seats.",
        },
      ],
    });
    expect(res.data).toEqual({
      passedOn: true,
      summary: "Passed the request to the sales team in Zoho CRM. They will follow up.",
    });
  });

  it("shows the existing record to its verified owner and suggests a deal", async () => {
    mockFetch(F.accountRoutes());
    const res = await server.call(
      "zoho_crm_create_lead",
      { email: "ana@acme.com", summary: "Wants 5 more seats." },
      verified({ email: "ana@acme.com" }),
    );
    expect(res.data.customer.name).toBe("Ana Lima");
    expect(res.data.next).toMatch(/zoho_crm_find_or_create_deal/);
  });

  it("adds to an existing lead found by phone", async () => {
    const { calls } = mockFetch(F.accountRoutes({ contacts: [], leads: [F.lead()] }));
    const res = await server.call(
      "zoho_crm_create_lead",
      { phone: "912 345 678", summary: "Call me back" },
      NOBODY,
    );
    expect(writes(calls)[0].body.data[0].Parent_Id).toEqual({
      module: { api_name: "Leads" },
      id: F.LEAD_ID,
    });
    expect(res.data).toEqual({
      passedOn: true,
      summary: "Passed the request to the sales team in Zoho CRM. They will follow up.",
    });
  });

  it("needs an email or phone and a summary", async () => {
    const { calls } = mockFetch(F.accountRoutes());
    expect(error(await server.call("zoho_crm_create_lead", { summary: "x" }, NOBODY)).code).toBe(
      "BAD_INPUT",
    );
    expect(
      error(await server.call("zoho_crm_create_lead", { email: "a@b.co", summary: " " }, NOBODY))
        .code,
    ).toBe("BAD_INPUT");
    expect(calls).toEqual([]);
  });

  it("reports OUTCOME_UNKNOWN when Zoho fails while saving", async () => {
    const { calls } = mockFetch(
      F.accountRoutes({
        contacts: [],
        extra: [
          {
            method: "POST",
            path: "/crm/v8/Leads",
            reply: () => ({ status: 500, body: { code: "INTERNAL_ERROR" } }),
          },
        ],
      }),
    );
    const res = await server.call(
      "zoho_crm_create_lead",
      { email: "c@d.com", summary: "x" },
      NOBODY,
    );
    expect(error(res).code).toBe("OUTCOME_UNKNOWN");
    expect(writes(calls)).toHaveLength(1);
  });

  it("maps a missing permission to SCOPE_MISSING", async () => {
    mockFetch(
      F.accountRoutes({
        contacts: [],
        extra: [
          {
            method: "POST",
            path: "/crm/v8/Leads",
            reply: () => ({
              status: 401,
              body: {
                code: "OAUTH_SCOPE_MISMATCH",
                message: "invalid oauth scope",
                status: "error",
              },
            }),
          },
        ],
      }),
    );
    const res = await server.call(
      "zoho_crm_create_lead",
      { email: "c@d.com", summary: "x" },
      NOBODY,
    );
    expect(error(res).code).toBe("SCOPE_MISSING");
  });
});
