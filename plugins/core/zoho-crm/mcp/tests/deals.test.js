/**
 * zoho_crm_find_or_create_deal and zoho_crm_update_deal_stage against a stubbed
 * Zoho CRM.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch, verified, NOBODY } = require("./harness");
const { registerDealTools } = require("../tools/deals");
const { resetCaches } = require("../lib/zoho");
const { todayIn, parseDate } = require("../lib/format");
const F = require("./fixtures");

let server;
beforeEach(() => {
  process.env.ZOHO_CRM_API_DOMAIN = "https://www.zohoapis.com";
  process.env.ZOHO_CRM_ACCESS_TOKEN = "tok";
  resetCaches();
  server = createFakeServer();
  registerDealTools(server);
});
afterEach(() => {
  delete process.env.ZOHO_CRM_DEFAULT_PIPELINE;
});

const error = (res) => JSON.parse(res.text);
const writes = (calls) => calls.filter((c) => c.method !== "GET");
const ANA = verified({ email: "ana@acme.com" });

describe("zoho_crm_find_or_create_deal", () => {
  it("creates a deal linked to the contact and account, in the first open stage", async () => {
    process.env.ZOHO_CRM_DEFAULT_PIPELINE = "Standard (Standard)";
    const { calls } = mockFetch(F.accountRoutes({ deals: [] }));
    const res = await server.call("zoho_crm_find_or_create_deal", {
      email: "ana@acme.com",
      deal_name: "Acme – 20 seats",
      amount: 5000,
      description: "Upgrade",
    });
    expect(res.isError).toBe(false);
    const in30 = parseDate("in 30 days", todayIn("America/Sao_Paulo"));
    const [post] = writes(calls);
    expect(post.path).toBe("/crm/v8/Deals");
    expect(post.body.data[0]).toEqual({
      Deal_Name: "Acme – 20 seats",
      Stage: "Qualification",
      Closing_Date: in30,
      Amount: 5000,
      Pipeline: "Standard (Standard)",
      Contact_Name: { id: F.CONTACT_ID },
      Account_Name: { id: F.ACCOUNT_ID },
      Description: "Upgrade",
    });
    expect(res.data.summary).toBe(
      `Opened the deal "Acme – 20 seats" for Ana Lima in stage Qualification, expected to close by ${in30}.`,
    );
  });

  it("opens a customer's deal in the first open stage, ignoring stage and amount", async () => {
    const { calls } = mockFetch(F.accountRoutes({ deals: [] }));
    const res = await server.call(
      "zoho_crm_find_or_create_deal",
      { email: "ana@acme.com", stage: "Closed Won", amount: 1 },
      ANA,
    );
    expect(res.isError).toBe(false);
    const body = writes(calls)[0].body.data[0];
    expect(body.Stage).toBe("Qualification");
    expect(body).not.toHaveProperty("Amount");
  });

  it("reuses the open deal with the same name instead of duplicating it", async () => {
    const { calls } = mockFetch(F.accountRoutes());
    const res = await server.call(
      "zoho_crm_find_or_create_deal",
      { email: "ana@acme.com", deal_name: "acme - annual plan" },
      ANA,
    );
    expect(res.data.created).toBe(false);
    expect(res.data.deal.id).toBe(F.DEAL_ID);
    expect(writes(calls)).toEqual([]);
  });

  it("matches a stage leniently and reads closing dates the customer says", async () => {
    const { calls } = mockFetch(F.accountRoutes({ deals: [] }));
    await server.call("zoho_crm_find_or_create_deal", {
      email: "ana@acme.com",
      stage: "proposal",
      closing_date: "31/01/2027",
    });
    expect(writes(calls)[0].body.data[0]).toMatchObject({
      Deal_Name: "Acme Ltd – chat",
      Stage: "Proposal/Price Quote",
      Closing_Date: "2027-01-31",
    });
  });

  it("lists the stages when the one given does not exist, and does not write", async () => {
    const { calls } = mockFetch(F.accountRoutes({ deals: [] }));
    const res = await server.call("zoho_crm_find_or_create_deal", {
      email: "ana@acme.com",
      stage: "shipped",
    });
    expect(error(res).code).toBe("BAD_INPUT");
    expect(error(res).message).toContain("Qualification, Needs Analysis");
    expect(error(res).message).not.toContain("Old stage");
    expect(writes(calls)).toEqual([]);
  });

  it("asks for a pipeline when the account requires one", async () => {
    mockFetch(
      F.accountRoutes({
        deals: [],
        extra: [
          {
            method: "POST",
            path: "/crm/v8/Deals",
            reply: () => ({
              status: 400,
              body: {
                data: [
                  {
                    code: "MANDATORY_NOT_FOUND",
                    details: { api_name: "Pipeline" },
                    message: "required field not found",
                    status: "error",
                  },
                ],
              },
            }),
          },
        ],
      }),
    );
    const res = await server.call("zoho_crm_find_or_create_deal", { email: "ana@acme.com" }, ANA);
    expect(error(res).code).toBe("PRECONDITION");
    expect(error(res).message).toMatch(/default pipeline/);
  });

  it("refuses a customer who is still a lead", async () => {
    const { calls } = mockFetch(F.accountRoutes({ contacts: [], leads: [F.lead()] }));
    const res = await server.call(
      "zoho_crm_find_or_create_deal",
      { email: "bruno@beta.io" },
      verified({ email: "bruno@beta.io" }),
    );
    expect(error(res).code).toBe("PRECONDITION");
    expect(error(res).message).toMatch(/still a lead/);
    expect(writes(calls)).toEqual([]);
  });

  it("refuses an unverified caller before any request", async () => {
    const { calls } = mockFetch(F.accountRoutes());
    const res = await server.call(
      "zoho_crm_find_or_create_deal",
      { email: "ana@acme.com" },
      NOBODY,
    );
    expect(error(res).code).toBe("PRECONDITION");
    expect(calls).toEqual([]);
  });

  it("says NOT_FOUND for an unknown contact", async () => {
    mockFetch(F.accountRoutes({ contacts: [] }));
    const res = await server.call("zoho_crm_find_or_create_deal", { email: "new@x.com" });
    expect(error(res).code).toBe("NOT_FOUND");
  });
});

describe("zoho_crm_update_deal_stage", () => {
  it("moves the customer's only open deal to the matched stage", async () => {
    const { calls } = mockFetch(F.accountRoutes());
    const res = await server.call("zoho_crm_update_deal_stage", {
      email: "ana@acme.com",
      stage: "negotiation",
    });
    const [put] = writes(calls);
    expect(put.method).toBe("PUT");
    expect(put.path).toBe(`/crm/v8/Deals/${F.DEAL_ID}`);
    expect(put.body).toEqual({ data: [{ Stage: "Negotiation/Review" }] });
    expect(res.data.summary).toBe(
      'Moved the deal "Acme – annual plan" from Qualification to Negotiation/Review.',
    );
  });

  it("asks which deal when the customer has several open ones", async () => {
    const deals = [
      F.deal(),
      F.deal({ id: "4876876000000003002", Deal_Name: "Acme – support add-on" }),
    ];
    const { calls } = mockFetch(F.accountRoutes({ deals }));
    const res = await server.call("zoho_crm_update_deal_stage", {
      email: "ana@acme.com",
      stage: "proposal",
    });
    expect(error(res).code).toBe("BAD_INPUT");
    expect(error(res).details.deals).toHaveLength(2);
    expect(writes(calls)).toEqual([]);

    const named = await server.call("zoho_crm_update_deal_stage", {
      email: "ana@acme.com",
      deal: "support",
      stage: "proposal",
    });
    expect(named.data.deal.id).toBe("4876876000000003002");
  });

  it("is staff only: a verified customer cannot move even their own deal", async () => {
    const { calls } = mockFetch(F.accountRoutes());
    for (const who of [ANA, NOBODY]) {
      const res = await server.call(
        "zoho_crm_update_deal_stage",
        { email: "ana@acme.com", stage: "Closed Won" },
        who,
      );
      expect(error(res).code).toBe("PRECONDITION");
      expect(error(res).message).toMatch(/zoho_crm_add_note/);
    }
    expect(calls).toEqual([]);
  });

  it("lets staff reopen a closed deal", async () => {
    const deals = [F.deal({ Stage: "Closed Won" })];
    mockFetch(F.accountRoutes({ deals }));
    const staff = await server.call("zoho_crm_update_deal_stage", {
      email: "ana@acme.com",
      deal: "annual",
      stage: "negotiation",
    });
    expect(staff.data.updated).toBe(true);
  });

  it("changes nothing when the deal is already in that stage", async () => {
    const { calls } = mockFetch(F.accountRoutes());
    const res = await server.call("zoho_crm_update_deal_stage", {
      email: "ana@acme.com",
      stage: "Qualification",
    });
    expect(res.data.updated).toBe(false);
    expect(writes(calls)).toEqual([]);
  });

  it("says NOT_FOUND when the contact has no deals", async () => {
    mockFetch(F.accountRoutes({ deals: [] }));
    const res = await server.call("zoho_crm_update_deal_stage", {
      email: "ana@acme.com",
      stage: "x",
    });
    expect(error(res).code).toBe("NOT_FOUND");
    expect(error(res).message).toMatch(/zoho_crm_find_or_create_deal/);
  });

  it("refuses another customer's deal", async () => {
    const { calls } = mockFetch(F.accountRoutes());
    const res = await server.call(
      "zoho_crm_update_deal_stage",
      { email: "ana@acme.com", stage: "proposal" },
      verified({ email: "mallory@evil.com" }),
    );
    expect(error(res).code).toBe("PRECONDITION");
    expect(writes(calls)).toEqual([]);
  });
});
