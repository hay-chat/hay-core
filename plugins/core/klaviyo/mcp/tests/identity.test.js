/**
 * Who may read what: marketing data is the team's, profile reads are limited to
 * the verified customer's own, and ids cannot change the API path. Boots the
 * real server over an in-memory transport with `fetch` stubbed.
 */
import { createRequire } from "node:module";
import { describe, it, expect, beforeAll, beforeEach } from "vitest";

const require = createRequire(import.meta.url);
const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = require("@modelcontextprotocol/sdk/inMemory.js");
const { CUSTOMER_META_KEY } = require("@hay/plugin-sdk/identity");

const OTHER = { id: "P2", attributes: { email: "other@example.com" } };
const MINE = { id: "P1", attributes: { email: "ana@example.com" } };

const STAFF = { trust: "staff" };
const NOBODY = { trust: "none" };
const ANA = {
  trust: "verified",
  source: "webchat_signature",
  externalId: "ext-1",
  email: "ana@example.com",
  phone: null,
};

let client;
let calls;
let replies;

beforeAll(async () => {
  process.env.PRIVATE_API_KEY = "test-key";
  const connect = McpServer.prototype.connect;
  let booted;
  McpServer.prototype.connect = async function () {
    booted = this; // the server index.js builds; skip its stdio transport
  };
  try {
    require("../index.js");
  } finally {
    McpServer.prototype.connect = connect;
  }
  await Promise.resolve();
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await booted.connect(serverSide);
  client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(clientSide);
});

beforeEach(() => {
  calls = [];
  replies = {};
  global.fetch = async (input, init) => {
    const url = new URL(String(input));
    calls.push({ url, method: init.method, body: init.body && JSON.parse(init.body) });
    const data = replies[url.pathname] ?? [];
    return { ok: true, status: 200, text: async () => JSON.stringify({ data }) };
  };
});

async function call(name, args, customer) {
  const res = await client.callTool({
    name,
    arguments: args,
    _meta: { [CUSTOMER_META_KEY]: customer },
  });
  return { isError: Boolean(res.isError), text: res.content[0].text };
}

const TEAM_ONLY = [
  ["get_account_details", {}],
  ["get_campaigns", { channel: "email" }],
  ["get_campaign", { campaignId: "C1" }],
  ["create_campaign", { name: "n", campaignMessage: {}, includedAudiences: ["L1"] }],
  ["assign_template_to_campaign_message", { campaignMessageId: "M1", emailTemplateId: "T1" }],
  ["get_flows", {}],
  ["get_flow", { flowId: "F1" }],
  ["upload_image_from_url", { imageUrl: "https://example.com/a.png" }],
  ["get_lists", {}],
  ["get_list", { listId: "L1" }],
  ["get_metrics", {}],
  ["get_metric", { metricId: "M1" }],
  ["get_campaign_report", { statistics: ["opens"], conversionMetricId: "M1" }],
  ["get_flow_report", { statistics: ["opens"], conversionMetricId: "M1" }],
  ["get_segments", {}],
  ["get_segment", { segmentId: "S1" }],
  ["create_email_template", { name: "n", html: "<html></html>" }],
  ["get_email_template", { templateId: "T1" }],
];

describe("marketing data is for the team only", () => {
  it.each(TEAM_ONLY)("%s is refused to a shopper without calling Klaviyo", async (name, args) => {
    for (const customer of [ANA, NOBODY]) {
      const res = await call(name, args, customer);
      expect(res.isError).toBe(true);
      expect(res.text).toContain("PRECONDITION");
    }
    expect(calls).toHaveLength(0);
  });

  it.each(TEAM_ONLY)("%s runs for staff", async (name, args) => {
    const res = await call(name, args, STAFF);
    expect(res.isError).toBe(false);
    expect(calls).toHaveLength(1);
  });

  it("leaves the product catalog open", async () => {
    const res = await call("get_catalog_items", {}, NOBODY);
    expect(res.isError).toBe(false);
  });
});

describe("profile reads are the verified customer's own", () => {
  it.each([
    ["filter", 'equals(email,"other@example.com")'],
    ["sort", "created"],
    ["pageCursor", "abc"],
  ])("get_profiles refuses a shopper's %s", async (key, value) => {
    const res = await call("get_profiles", { [key]: value }, ANA);
    expect(res.text).toContain("PRECONDITION");
    expect(calls).toHaveLength(0);
  });

  it("get_profiles searches by the verified email and drops other rows", async () => {
    replies["/api/profiles/"] = [MINE, OTHER];
    const res = await call("get_profiles", {}, ANA);
    expect(res.isError).toBe(false);
    expect(calls).toHaveLength(1);
    expect(calls[0].url.searchParams.get("filter")).toBe('equals(email,"ana@example.com")');
    expect(res.text).toContain("P1");
    expect(res.text).not.toContain("other@example.com");
  });

  it("get_profiles searches by phone when there is no verified email", async () => {
    replies["/api/profiles/"] = [{ id: "P3", attributes: { phone_number: "+5511987654321" } }];
    const res = await call("get_profiles", {}, { ...ANA, email: null, phone: "+5511987654321" });
    expect(res.text).toContain("P3");
    expect(calls[0].url.searchParams.get("filter")).toBe('equals(phone_number,"+5511987654321")');
  });

  it("refuses a verified value that could change the filter", async () => {
    const res = await call("get_profiles", {}, { ...ANA, email: 'a"b@example.com' });
    expect(res.text).toContain("PRECONDITION");
    expect(calls).toHaveLength(0);
  });

  it("an unverified visitor reads no profile and nothing is fetched", async () => {
    for (const [name, args] of [
      ["get_profiles", {}],
      ["get_profile", { profileId: "P1" }],
      ["get_events", {}],
    ]) {
      const res = await call(name, args, NOBODY);
      expect(res.text).toContain("PRECONDITION");
    }
    expect(calls).toHaveLength(0);
  });

  it("get_profile returns only the customer's own profile", async () => {
    replies["/api/profiles/P1/"] = MINE;
    replies["/api/profiles/P2/"] = OTHER;
    const mine = await call("get_profile", { profileId: "P1" }, ANA);
    expect(mine.text).toContain("ana@example.com");
    const other = await call("get_profile", { profileId: "P2" }, ANA);
    expect(other.text).toContain("PRECONDITION");
    expect(other.text).not.toContain("other@example.com");
  });

  it("get_events is narrowed to the customer's own profile", async () => {
    replies["/api/profiles/"] = [MINE];
    const res = await call("get_events", {}, ANA);
    expect(res.isError).toBe(false);
    expect(calls[1].url.pathname).toBe("/api/events/");
    expect(calls[1].url.searchParams.get("filter")).toBe('equals(profile_id,"P1")');
  });

  it("get_events returns nothing when the customer has no profile", async () => {
    replies["/api/profiles/"] = [OTHER];
    const res = await call("get_events", {}, ANA);
    expect(JSON.parse(res.text)).toEqual({ data: [] });
    expect(calls).toHaveLength(1);
  });

  it("get_events refuses a shopper's own filter", async () => {
    const res = await call("get_events", { filter: 'equals(profile_id,"P2")' }, ANA);
    expect(res.text).toContain("PRECONDITION");
    expect(calls).toHaveLength(0);
  });

  it("staff keep free search", async () => {
    await call("get_profiles", { filter: 'equals(email,"other@example.com")' }, STAFF);
    await call("get_events", { filter: 'equals(profile_id,"P2")' }, STAFF);
    expect(calls.map((c) => c.url.searchParams.get("filter"))).toEqual([
      'equals(email,"other@example.com")',
      'equals(profile_id,"P2")',
    ]);
  });
});

describe("ids must be Klaviyo ids", () => {
  it.each([
    ["get_flow", { flowId: "../profiles" }],
    ["get_email_template", { templateId: "../profiles/?page[size]=100&x=" }],
    ["get_campaign", { campaignId: ".." }],
    ["update_profile", { profileId: "../lists/L1/relationships/profiles", profileUpdateData: {} }],
    ["subscribe_profile_to_marketing", { channels: ["email"], listId: "a/b" }],
    ["unsubscribe_profile_from_marketing", { channels: ["email"], listId: "a/b" }],
  ])("%s rejects a malformed id without calling Klaviyo", async (name, args) => {
    const res = await call(name, args, STAFF);
    expect(res.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it("uses a valid id as one path segment", async () => {
    await call("get_flow", { flowId: "Y6nRLr" }, STAFF);
    expect(calls[0].url.pathname).toBe("/api/flows/Y6nRLr/");
  });
});

const WRITES = [
  ["create_event", { event: {}, profile: {}, metric: { name: "x" } }],
  ["create_profile", { profileData: { email: "ana@example.com" } }],
  ["update_profile", { profileId: "P1", profileUpdateData: {} }],
  ["subscribe_profile_to_marketing", { channels: ["email"], emailAddress: "ana@example.com" }],
  ["unsubscribe_profile_from_marketing", { channels: ["email"], emailAddress: "ana@example.com" }],
];

/** The JSON bodies of the writes sent to Klaviyo. */
const sent = () => calls.filter((c) => c.method !== "GET").map((c) => c.body.data);
const sentProfile = () => sent()[0].attributes.profiles.data[0].attributes;

describe("profile writes are the verified customer's own", () => {
  it.each(WRITES)("%s needs a verified customer", async (name, args) => {
    const res = await call(name, args, NOBODY);
    expect(res.text).toContain("PRECONDITION");
    expect(res.text).toContain("not verified");
    expect(calls).toHaveLength(0);
  });

  it.each([
    ["create_event", { event: {}, profile: { id: "P2" }, metric: { name: "x" } }],
    [
      "create_event",
      {
        event: {},
        profile: { type: "profile", attributes: { email: "other@example.com" } },
        metric: { name: "x" },
      },
    ],
    [
      "create_event",
      { event: {}, profile: { attributes: { external_id: "x" } }, metric: { name: "x" } },
    ],
    ["create_profile", { profileData: { email: "other@example.com" } }],
    ["create_profile", { profileData: { phone_number: "+5511987654321" } }],
    ["create_profile", { profileData: { external_id: "x" } }],
    ["update_profile", { profileId: "P1", profileUpdateData: { email: "other@example.com" } }],
    ["update_profile", { profileId: "P1", profileUpdateData: { phone_number: "+5511987654321" } }],
    ["update_profile", { profileId: "P1", profileUpdateData: { external_id: "x" } }],
    ["subscribe_profile_to_marketing", { channels: ["email"], emailAddress: "other@example.com" }],
    ["subscribe_profile_to_marketing", { channels: ["email"], profileId: "P2" }],
    ["subscribe_profile_to_marketing", { channels: ["sms"] }],
    [
      "unsubscribe_profile_from_marketing",
      { channels: ["email"], emailAddress: "other@example.com" },
    ],
    ["unsubscribe_profile_from_marketing", { channels: ["sms"], phoneNumber: "+5511987654321" }],
  ])("%s refuses identifiers that are not the customer's: %j", async (name, args) => {
    replies["/api/profiles/P1/"] = MINE;
    const res = await call(name, args, ANA);
    expect(res.text).toContain("PRECONDITION");
    expect(sent()).toHaveLength(0);
  });

  it("update_profile does not change another customer's profile", async () => {
    replies["/api/profiles/P2/"] = OTHER;
    const res = await call(
      "update_profile",
      { profileId: "P2", profileUpdateData: { first_name: "A" } },
      ANA,
    );
    expect(res.text).toContain("PRECONDITION");
    expect(res.text).not.toContain("other@example.com");
    expect(sent()).toHaveLength(0);
  });

  it("update_profile changes the customer's own profile", async () => {
    replies["/api/profiles/P1/"] = MINE;
    const res = await call(
      "update_profile",
      { profileId: "P1", profileUpdateData: { first_name: "Ana" } },
      ANA,
    );
    expect(res.isError).toBe(false);
    expect(calls.map((c) => c.method)).toEqual(["GET", "PATCH"]);
    expect(sent()[0].attributes).toEqual({ first_name: "Ana" });
  });

  it("create_profile uses the verified contact", async () => {
    const res = await call("create_profile", { profileData: { first_name: "Ana" } }, ANA);
    expect(res.isError).toBe(false);
    expect(sent()[0].attributes).toEqual({ first_name: "Ana", email: "ana@example.com" });
  });

  it.each(["subscribe_profile_to_marketing", "unsubscribe_profile_from_marketing"])(
    "%s acts on the verified contact when none is given",
    async (name) => {
      const res = await call(name, { channels: ["email"] }, ANA);
      expect(res.isError).toBe(false);
      expect(sentProfile()).toMatchObject({ email: "ana@example.com", phone_number: null });
    },
  );

  it("sends the verified phone for sms", async () => {
    const res = await call(
      "unsubscribe_profile_from_marketing",
      { channels: ["sms"], phoneNumber: "11 98765-4321" },
      { ...ANA, email: null, phone: "+5511987654321" },
    );
    expect(res.isError).toBe(false);
    expect(sentProfile()).toMatchObject({ email: null, phone_number: "+5511987654321" });
  });

  it("create_event is recorded on the verified contact", async () => {
    const res = await call(
      "create_event",
      {
        event: { properties: {} },
        profile: { type: "profile", attributes: { email: "ANA@example.com" } },
        metric: { name: "x" },
      },
      ANA,
    );
    expect(res.isError).toBe(false);
    expect(sent()[0].attributes.profile).toEqual({
      data: { type: "profile", attributes: { email: "ana@example.com" } },
    });
  });

  it.each(WRITES)("%s runs for staff with what they asked", async (name, args) => {
    const res = await call(name, args, STAFF);
    expect(res.isError).toBe(false);
    expect(calls).toHaveLength(1);
  });
});
