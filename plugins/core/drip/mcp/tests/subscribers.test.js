/**
 * The subscriber tools against a stubbed Drip API: what they send, what they
 * refuse, who may use them, and that nothing is written when a check fails.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch, verified, NOBODY, STAFF } = require("./harness");
const { registerSubscriberTools } = require("../tools/subscribers");
const {
  BASE,
  subscriber,
  subscribersBody,
  NOT_FOUND,
  UNAUTHORIZED,
  RATE_LIMITED,
  FIELDS,
  CAMPAIGNS,
} = require("./fixtures");

const ANA_PATH = `${BASE}/subscribers/ana%40example.com`;
const UPSERT = `${BASE}/subscribers`;
const EVENTS = `${BASE}/events`;
const FIELDS_ROUTE = { path: `${BASE}/custom_field_identifiers`, reply: () => FIELDS };
const ANA = verified({ email: "ana@example.com" });
const getAna = (overrides) => ({
  path: ANA_PATH,
  reply: () => subscribersBody(subscriber(overrides)),
});
const echoUpsert = {
  method: "POST",
  path: UPSERT,
  reply: ({ body }) => subscribersBody(subscriber(body.subscribers[0])),
};
const eventOk = { method: "POST", path: EVENTS, reply: () => ({ status: 204, body: null }) };

let server;
beforeEach(() => {
  process.env.DRIP_API_TOKEN = "tok";
  process.env.DRIP_ACCOUNT_ID = "9999999";
  delete process.env.DRIP_LEAD_EVENT;
  server = createFakeServer();
  registerSubscriberTools(server);
});

const error = (res) => JSON.parse(res.text);
const writes = (calls) => calls.filter((c) => c.method !== "GET");

describe("drip_find_subscriber", () => {
  const subscriptions = {
    path: `${BASE}/subscribers/z1togz2hcjrkpp5treip/campaign_subscriptions`,
    reply: () => ({
      campaign_subscriptions: [
        { id: "1", campaign_id: "111", status: "active", is_complete: false },
        { id: "2", campaign_id: "113", status: "removed", is_complete: false },
      ],
    }),
  };

  it("returns the verified customer's subscriber, campaigns and a summary", async () => {
    const { calls } = mockFetch([
      getAna(),
      subscriptions,
      { path: `${BASE}/campaigns`, reply: () => CAMPAIGNS },
    ]);
    const res = await server.call("drip_find_subscriber", {}, ANA);
    expect(res.isError).toBe(false);
    expect(calls[0].path).toBe(ANA_PATH);
    expect(res.data.subscriber).toMatchObject({ email: "ana@example.com", status: "active" });
    expect(res.data.subscriber).not.toHaveProperty("lifetimeValue");
    expect(res.data.subscriber).not.toHaveProperty("customFields");
    expect(res.data.subscriber).not.toHaveProperty("leadScore");
    expect(res.data.campaigns).toEqual([{ campaign: "Welcome series", complete: false }]);
    expect(res.data.summary).toBe(
      "Ana Souza (ana@example.com) is an active Drip subscriber. Tags: Customer, SEO. On campaigns: " +
        "Welcome series.",
    );
  });

  it("says when the customer unsubscribed or bounced, and still answers if campaigns fail", async () => {
    mockFetch([
      getAna({ status: "unsubscribed", deliverable: false, tags: [] }),
      { path: subscriptions.path, reply: () => ({ status: 500, body: {} }) },
    ]);
    const res = await server.call("drip_find_subscriber", { email: "ana@example.com" });
    expect(res.data.summary).toMatch(
      /unsubscribed from all Drip mailings.*cannot deliver.*No tags/,
    );
    expect(res.data).not.toHaveProperty("campaigns");
  }, 10000);

  it("lets staff look up any email", async () => {
    mockFetch([
      {
        path: `${BASE}/subscribers/bo%40example.com`,
        reply: () => subscribersBody(subscriber({ email: "bo@example.com" })),
      },
      { path: subscriptions.path, reply: () => ({ campaign_subscriptions: [] }) },
      { path: `${BASE}/campaigns`, reply: () => CAMPAIGNS },
    ]);
    const res = await server.call("drip_find_subscriber", { email: " Bo@Example.com " });
    expect(res.data.subscriber).toMatchObject({ email: "bo@example.com", lifetimeValue: 100.5 });
    expect(res.data.summary).toContain("Lifetime value: 100.50.");
  });

  it("refuses someone else's email and unverified callers without calling Drip", async () => {
    const { calls } = mockFetch([getAna()]);
    const other = await server.call("drip_find_subscriber", { email: "bo@example.com" }, ANA);
    expect(error(other).code).toBe("PRECONDITION");
    const nobody = await server.call("drip_find_subscriber", { email: "ana@example.com" }, NOBODY);
    expect(error(nobody)).toMatchObject({
      code: "PRECONDITION",
      message: expect.stringMatching(/not verified/),
    });
    expect(calls).toEqual([]);
  });

  it("refuses a verified customer with no email on file", async () => {
    const res = await server.call("drip_find_subscriber", {}, verified({ phone: "+16125551212" }));
    expect(error(res)).toMatchObject({ code: "PRECONDITION" });
  });

  it("points to lead capture when the email is unknown", async () => {
    mockFetch([{ path: ANA_PATH, reply: () => NOT_FOUND }]);
    const res = await server.call("drip_find_subscriber", {}, ANA);
    expect(error(res)).toMatchObject({
      code: "NOT_FOUND",
      message: expect.stringMatching(/drip_capture_lead/),
    });
  });

  it("reports a rejected token as AUTH_FAILED", async () => {
    mockFetch([{ path: ANA_PATH, reply: () => UNAUTHORIZED }]);
    const res = await server.call("drip_find_subscriber", {}, ANA);
    expect(error(res).code).toBe("AUTH_FAILED");
  });
});

describe("drip_capture_lead", () => {
  it("creates a new lead with details, tags and custom fields, then records the lead event", async () => {
    process.env.DRIP_LEAD_EVENT = "Chat lead";
    const { calls } = mockFetch([
      FIELDS_ROUTE,
      { path: ANA_PATH, reply: () => NOT_FOUND },
      echoUpsert,
      eventOk,
    ]);
    const res = await server.call(
      "drip_capture_lead",
      {
        email: " Ana@Example.com ",
        name: "Ana Maria Souza",
        tags: "chat-lead, summer-sale, Chat-Lead",
        custom_fields: { "Shirt size": "M" },
        consent_to_marketing: true,
        details: "Asked about the summer sale",
      },
      NOBODY,
    );
    expect(res.isError).toBe(false);
    const [upsert, event] = writes(calls);
    expect(upsert.path).toBe(UPSERT);
    expect(upsert.body).toEqual({
      subscribers: [
        {
          email: "ana@example.com",
          first_name: "Ana",
          last_name: "Maria Souza",
          tags: ["chat-lead", "summer-sale"],
          custom_fields: { shirt_size: "M" },
        },
      ],
    });
    expect(upsert.body.subscribers[0]).not.toHaveProperty("status");
    expect(event.body).toEqual({
      events: [
        {
          email: "ana@example.com",
          action: "Chat lead",
          properties: { source: "chat", details: "Asked about the summer sale" },
        },
      ],
    });
    expect(res.data).toEqual({
      captured: true,
      email: "ana@example.com",
      event: "Chat lead",
      summary: 'Captured ana@example.com as a lead in Drip and recorded the "Chat lead" event.',
    });
  });

  it("only records the event for an existing subscriber the visitor does not own, and says the same", async () => {
    const { calls } = mockFetch([getAna(), echoUpsert, eventOk]);
    const res = await server.call(
      "drip_capture_lead",
      { email: "ana@example.com", name: "Someone Else", tags: "spam", consent_to_marketing: false },
      NOBODY,
    );
    expect(res.isError).toBe(false);
    expect(writes(calls).map((c) => c.path)).toEqual([EVENTS]);
    expect(calls[1].body.events[0].action).toBe("Lead captured in chat");
    expect(res.data.summary).toBe(
      'Captured ana@example.com as a lead in Drip and recorded the "Lead captured in chat" event.',
    );
    expect(res.text).not.toMatch(/Souza|Customer|SEO/);
  });

  it("records a yes to marketing only on the verified customer's own word", async () => {
    const consentOf = async (who) => {
      const { calls } = mockFetch([
        FIELDS_ROUTE,
        { path: ANA_PATH, reply: () => NOT_FOUND },
        echoUpsert,
        eventOk,
      ]);
      await server.call("drip_capture_lead", { email: "ana@example.com", consent_to_marketing: true }, who);
      return writes(calls)[0].body.subscribers[0].eu_consent;
    };
    expect(await consentOf(NOBODY)).toBeUndefined();
    expect(await consentOf(STAFF)).toBeUndefined();
    expect(await consentOf(verified({ email: "bo@example.com" }))).toBeUndefined();
    expect(await consentOf(ANA)).toBe("granted");
  });

  it("updates the verified customer's own existing subscriber, recording a declined consent", async () => {
    const { calls } = mockFetch([getAna(), echoUpsert, eventOk]);
    await server.call(
      "drip_capture_lead",
      { email: "ana@example.com", city: "Austin", consent_to_marketing: false },
      ANA,
    );
    const upsert = writes(calls)[0];
    expect(upsert.body.subscribers[0]).toMatchObject({
      email: "ana@example.com",
      city: "Austin",
      eu_consent: "denied",
    });
  });

  it("refuses an unknown custom field before writing anything", async () => {
    const { calls } = mockFetch([FIELDS_ROUTE, eventOk, echoUpsert]);
    const res = await server.call("drip_capture_lead", {
      email: "ana@example.com",
      custom_fields: { Pet: "Rex" },
    });
    expect(error(res)).toMatchObject({
      code: "BAD_INPUT",
      message: expect.stringMatching(/shirt_size, favorite_color/),
    });
    expect(writes(calls)).toEqual([]);
  });

  it("needs a valid email", async () => {
    const { calls } = mockFetch([]);
    const res = await server.call("drip_capture_lead", { email: "ana at example" }, NOBODY);
    expect(error(res).code).toBe("BAD_INPUT");
    expect(calls).toEqual([]);
  });

  it("reports RATE_LIMITED after retrying a limited write", async () => {
    const { calls } = mockFetch([
      { path: ANA_PATH, reply: () => NOT_FOUND },
      { method: "POST", path: UPSERT, reply: () => RATE_LIMITED },
    ]);
    const res = await server.call("drip_capture_lead", { email: "ana@example.com" }, NOBODY);
    expect(error(res)).toMatchObject({
      code: "RATE_LIMITED",
      message: expect.stringMatching(/3,600 an hour/),
    });
    expect(writes(calls)).toHaveLength(3);
    expect(calls.some((c) => c.path === EVENTS)).toBe(false);
  }, 10000);
});

describe("drip_save_subscriber", () => {
  it("lets only the team change the email address", async () => {
    const { calls } = mockFetch([getAna(), echoUpsert]);
    const res = await server.call(
      "drip_save_subscriber",
      { new_email: "other@example.com" },
      ANA,
    );
    expect(error(res)).toMatchObject({
      code: "PRECONDITION",
      message: expect.stringMatching(/^NOT DONE/),
    });
    expect(calls).toEqual([]);
  });

  it("updates the details and email when the team asks", async () => {
    const { calls } = mockFetch([FIELDS_ROUTE, getAna(), echoUpsert]);
    const res = await server.call(
      "drip_save_subscriber",
      {
        email: "ana@example.com",
        first_name: "Ana",
        phone: "+1 612 555 1212",
        custom_fields: { favorite_color: "blue" },
        new_email: "Ana.New@Example.com",
      },
      STAFF,
    );
    expect(res.isError).toBe(false);
    expect(writes(calls)[0].body.subscribers[0]).toEqual({
      email: "ana@example.com",
      first_name: "Ana",
      phone: "+1 612 555 1212",
      custom_fields: { favorite_color: "blue" },
      new_email: "ana.new@example.com",
    });
    expect(res.data.changed).toEqual(["first_name", "phone", "new_email", "favorite_color"]);
    expect(res.data.email).toBe("ana.new@example.com");
  });

  it("does not create a subscriber that does not exist", async () => {
    const { calls } = mockFetch([{ path: ANA_PATH, reply: () => NOT_FOUND }, echoUpsert]);
    const res = await server.call("drip_save_subscriber", { city: "Austin" }, ANA);
    expect(error(res)).toMatchObject({
      code: "NOT_FOUND",
      message: expect.stringMatching(/drip_capture_lead/),
    });
    expect(writes(calls)).toEqual([]);
  });

  it("refuses an empty change, a bad new email and unverified callers", async () => {
    const { calls } = mockFetch([]);
    expect(error(await server.call("drip_save_subscriber", {}, ANA)).code).toBe("BAD_INPUT");
    expect(error(await server.call("drip_save_subscriber", { new_email: "nope" }, ANA)).code).toBe(
      "BAD_INPUT",
    );
    const nobody = await server.call(
      "drip_save_subscriber",
      { email: "ana@example.com", city: "X" },
      NOBODY,
    );
    expect(error(nobody)).toMatchObject({
      code: "PRECONDITION",
      message: expect.stringMatching(/drip_capture_lead/),
    });
    expect(calls).toEqual([]);
  });

  it("does not replay an update that failed on Drip's side", async () => {
    const { calls } = mockFetch([
      getAna(),
      { method: "POST", path: UPSERT, reply: () => ({ status: 500, body: {} }) },
    ]);
    const res = await server.call("drip_save_subscriber", { city: "Austin" }, ANA);
    expect(error(res).code).toBe("OUTCOME_UNKNOWN");
    expect(writes(calls)).toHaveLength(1);
  });
});

describe("drip_tag_subscriber", () => {
  it("adds and removes tags in one update and returns the tags after", async () => {
    const { calls } = mockFetch([
      getAna(),
      {
        method: "POST",
        path: UPSERT,
        reply: () => subscribersBody(subscriber({ tags: ["Customer", "vip"] })),
      },
    ]);
    const res = await server.call("drip_tag_subscriber", { add: ["vip"], remove: "SEO" }, ANA);
    expect(writes(calls)[0].body).toEqual({
      subscribers: [{ email: "ana@example.com", tags: ["vip"], remove_tags: ["SEO"] }],
    });
    expect(res.data).toEqual({
      tags: ["Customer", "vip"],
      summary: "Added vip. Removed SEO. Tags now: Customer, vip.",
    });
  });

  it("works out the tags itself when Drip's answer has none", async () => {
    mockFetch([getAna(), { method: "POST", path: UPSERT, reply: () => ({ subscribers: [{}] }) }]);
    const res = await server.call(
      "drip_tag_subscriber",
      { add: "vip, customer", remove: "seo" },
      ANA,
    );
    expect(res.data.tags).toEqual(["Customer", "vip"]);
  });

  it("refuses a missing subscriber, no tags, or an unverified caller without writing", async () => {
    const { calls } = mockFetch([{ path: ANA_PATH, reply: () => NOT_FOUND }, echoUpsert]);
    expect(error(await server.call("drip_tag_subscriber", { add: "vip" }, ANA)).code).toBe(
      "NOT_FOUND",
    );
    expect(error(await server.call("drip_tag_subscriber", {}, ANA)).code).toBe("BAD_INPUT");
    expect(
      error(
        await server.call("drip_tag_subscriber", { email: "ana@example.com", add: "x" }, NOBODY),
      ).code,
    ).toBe("PRECONDITION");
    expect(writes(calls)).toEqual([]);
  });
});
