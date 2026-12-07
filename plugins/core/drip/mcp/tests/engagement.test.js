/**
 * Events, unsubscribe and campaign/workflow tools against a stubbed Drip API.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch, verified, NOBODY, STAFF } = require("./harness");
const { registerEngagementTools } = require("../tools/engagement");
const {
  BASE,
  subscriber,
  subscribersBody,
  NOT_FOUND,
  UNAUTHORIZED,
  RATE_LIMITED,
  CAMPAIGNS,
  WORKFLOWS,
} = require("./fixtures");

const ANA_PATH = `${BASE}/subscribers/ana%40example.com`;
const EVENTS = `${BASE}/events`;
const UNSUBSCRIBE = `${ANA_PATH}/unsubscribe_all`;
const ANA = verified({ email: "ana@example.com" });
const getAna = (overrides) => ({
  path: ANA_PATH,
  reply: () => subscribersBody(subscriber(overrides)),
});
const campaignsRoute = { path: `${BASE}/campaigns`, reply: () => CAMPAIGNS };
const workflowsRoute = { path: `${BASE}/workflows`, reply: () => WORKFLOWS };

let server;
beforeEach(() => {
  process.env.DRIP_API_TOKEN = "tok";
  process.env.DRIP_ACCOUNT_ID = "9999999";
  process.env.DRIP_ALLOWED_SEQUENCES =
    "Welcome series, Welcome series VIP, Post-purchase follow-up, Paused one";
  server = createFakeServer();
  registerEngagementTools(server);
});

const error = (res) => JSON.parse(res.text);
const writes = (calls) => calls.filter((c) => c.method !== "GET");

describe("drip_record_event", () => {
  it("records a support contact on the verified customer's subscriber", async () => {
    const { calls } = mockFetch([
      getAna(),
      { method: "POST", path: EVENTS, reply: () => ({ status: 204, body: null }) },
    ]);
    const res = await server.call(
      "drip_record_event",
      { properties: { topic: "late delivery" } },
      ANA,
    );
    expect(writes(calls)[0].body).toEqual({
      events: [
        {
          email: "ana@example.com",
          action: "Contacted support",
          properties: { source: "chat", topic: "late delivery" },
        },
      ],
    });
    expect(res.data).toEqual({
      recorded: true,
      action: "Contacted support",
      summary: 'Recorded "Contacted support" for ana@example.com in Drip.',
    });
  });

  it("takes a custom action name", async () => {
    const { calls } = mockFetch([
      getAna(),
      { method: "POST", path: EVENTS, reply: () => ({ status: 204, body: null }) },
    ]);
    await server.call("drip_record_event", { action: " Asked about returns " }, ANA);
    expect(writes(calls)[0].body.events[0].action).toBe("Asked about returns");
  });

  it("refuses an unknown subscriber or an unverified caller without recording", async () => {
    const { calls } = mockFetch([{ path: ANA_PATH, reply: () => NOT_FOUND }]);
    expect(error(await server.call("drip_record_event", {}, ANA))).toMatchObject({
      code: "NOT_FOUND",
      message: expect.stringMatching(/drip_capture_lead/),
    });
    expect(
      error(await server.call("drip_record_event", { email: "ana@example.com" }, NOBODY)).code,
    ).toBe("PRECONDITION");
    expect(writes(calls)).toEqual([]);
  });

  it("reports a rate-limited event", async () => {
    mockFetch([getAna(), { method: "POST", path: EVENTS, reply: () => RATE_LIMITED }]);
    expect(error(await server.call("drip_record_event", {}, ANA)).code).toBe("RATE_LIMITED");
  }, 10000);
});

describe("drip_unsubscribe", () => {
  it("unsubscribes the verified customer from all mailings", async () => {
    const { calls } = mockFetch([
      getAna(),
      {
        method: "POST",
        path: UNSUBSCRIBE,
        reply: () => subscribersBody(subscriber({ status: "unsubscribed" })),
      },
    ]);
    const res = await server.call("drip_unsubscribe", {}, ANA);
    expect(writes(calls).map((c) => c.path)).toEqual([UNSUBSCRIBE]);
    expect(res.data).toEqual({
      unsubscribed: true,
      summary: "Unsubscribed ana@example.com from all Drip mailings. It takes effect now.",
    });
  });

  it("is a no-op for someone already unsubscribed", async () => {
    const { calls } = mockFetch([getAna({ status: "unsubscribed" })]);
    const res = await server.call("drip_unsubscribe", {}, ANA);
    expect(res.data).toMatchObject({ unsubscribed: true, alreadyUnsubscribed: true });
    expect(writes(calls)).toEqual([]);
  });

  it("says when Drip still shows the subscriber active", async () => {
    mockFetch([
      getAna(),
      { method: "POST", path: UNSUBSCRIBE, reply: () => subscribersBody(subscriber()) },
    ]);
    const res = await server.call("drip_unsubscribe", {}, ANA);
    expect(res.data.summary).toMatch(/still shows status "active"/);
  });

  it("points an unverified visitor to the unsubscribe link and changes nothing", async () => {
    const { calls } = mockFetch([getAna()]);
    const res = await server.call("drip_unsubscribe", { email: "ana@example.com" }, NOBODY);
    expect(error(res)).toMatchObject({
      code: "PRECONDITION",
      message: expect.stringMatching(/unsubscribe link/),
    });
    expect(calls).toEqual([]);
  });

  it("explains an unknown address and an unclear outcome", async () => {
    mockFetch([{ path: ANA_PATH, reply: () => NOT_FOUND }]);
    expect(error(await server.call("drip_unsubscribe", {}, ANA))).toMatchObject({
      code: "NOT_FOUND",
      message: expect.stringMatching(/not emailing that address/),
    });
    const { calls } = mockFetch([
      getAna(),
      { method: "POST", path: UNSUBSCRIBE, reply: () => ({ status: 502, body: {} }) },
    ]);
    expect(error(await server.call("drip_unsubscribe", {}, ANA)).code).toBe("OUTCOME_UNKNOWN");
    expect(writes(calls)).toHaveLength(1);
  });

  it("reports a rejected token", async () => {
    mockFetch([{ path: ANA_PATH, reply: () => UNAUTHORIZED }]);
    expect(error(await server.call("drip_unsubscribe", {}, ANA)).code).toBe("AUTH_FAILED");
  });
});

describe("drip_list_sequences", () => {
  it("lists only the active campaigns and workflows the merchant allowed", async () => {
    const { calls } = mockFetch([campaignsRoute, workflowsRoute]);
    const res = await server.call("drip_list_sequences", {}, NOBODY);
    expect(calls.every((c) => c.query.get("status") === "active")).toBe(true);
    expect(res.data.sequences).toEqual([
      { name: "Welcome series", kind: "campaign" },
      { name: "Welcome series VIP", kind: "campaign" },
      { name: "Post-purchase follow-up", kind: "workflow" },
    ]);
  });

  it("says nothing is allowed without calling Drip", async () => {
    process.env.DRIP_ALLOWED_SEQUENCES = "";
    const { calls } = mockFetch([]);
    const res = await server.call("drip_list_sequences", {});
    expect(res.data.summary).toMatch(/has not allowed/);
    expect(calls).toEqual([]);
  });
});

describe("drip_start_sequence", () => {
  it("subscribes the verified customer to an allowed email series campaign", async () => {
    const { calls } = mockFetch([
      campaignsRoute,
      workflowsRoute,
      getAna(),
      {
        method: "POST",
        path: `${BASE}/campaigns/111/subscribers`,
        reply: () => subscribersBody(subscriber()),
      },
    ]);
    const res = await server.call("drip_start_sequence", { name: "welcome series" }, ANA);
    expect(writes(calls)[0].body).toEqual({ subscribers: [{ email: "ana@example.com" }] });
    expect(res.data).toMatchObject({ started: true, kind: "campaign", name: "Welcome series" });
  });

  it("starts a workflow when asked for one", async () => {
    const { calls } = mockFetch([
      workflowsRoute,
      { path: ANA_PATH, reply: () => NOT_FOUND },
      {
        method: "POST",
        path: `${BASE}/workflows/222/subscribers`,
        reply: () => subscribersBody(subscriber()),
      },
    ]);
    const res = await server.call(
      "drip_start_sequence",
      { name: "post purchase", kind: "workflow" },
      ANA,
    );
    expect(calls.some((c) => c.path === `${BASE}/campaigns`)).toBe(false);
    expect(res.data.summary).toBe(
      'Started ana@example.com on the "Post-purchase follow-up" workflow in Drip.',
    );
  });

  it("refuses a customer who unsubscribed from all mailings", async () => {
    const { calls } = mockFetch([
      campaignsRoute,
      workflowsRoute,
      getAna({ status: "unsubscribed" }),
    ]);
    const res = await server.call("drip_start_sequence", { name: "Welcome series" }, ANA);
    expect(error(res)).toMatchObject({
      code: "PRECONDITION",
      message: expect.stringMatching(/unsubscribed/),
    });
    expect(writes(calls)).toEqual([]);
  });

  it("asks which one when the name is ambiguous, and refuses names the merchant did not allow", async () => {
    const { calls } = mockFetch([campaignsRoute, workflowsRoute]);
    expect(
      error(await server.call("drip_start_sequence", { name: "welcome" }, ANA)).message,
    ).toMatch(/More than one/);
    expect(
      error(await server.call("drip_start_sequence", { name: "Winback" }, ANA)).message,
    ).toMatch(/No campaign or workflow/);
    expect(writes(calls)).toEqual([]);
  });

  it("refuses when nothing is allowed, or for an unverified caller", async () => {
    const { calls } = mockFetch([]);
    expect(
      error(
        await server.call("drip_start_sequence", { email: "ana@example.com", name: "x" }, NOBODY),
      ).code,
    ).toBe("PRECONDITION");
    process.env.DRIP_ALLOWED_SEQUENCES = "";
    expect(
      error(await server.call("drip_start_sequence", { name: "Welcome series" }, ANA)).message,
    ).toMatch(/has not allowed/);
    expect(calls).toEqual([]);
  });

  it("never starts a sequence on staff's word: it is the customer's own consent", async () => {
    const { calls } = mockFetch([campaignsRoute, workflowsRoute, getAna()]);
    for (const who of [STAFF, verified({ email: "bo@example.com" })]) {
      const res = await server.call(
        "drip_start_sequence",
        { email: "ana@example.com", name: "Welcome series" },
        who,
      );
      expect(error(res).code).toBe("PRECONDITION");
    }
    expect(calls).toEqual([]);
  });

  it("refuses when no allowed one is active", async () => {
    process.env.DRIP_ALLOWED_SEQUENCES = "Paused one";
    const { calls } = mockFetch([campaignsRoute, workflowsRoute]);
    expect(
      error(await server.call("drip_start_sequence", { name: "Paused one" }, ANA)).message,
    ).toMatch(/active/);
    expect(writes(calls)).toEqual([]);
  });
});
