import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch, asVerified, ANONYMOUS, AS_STAFF } = require("./harness");
const { account, accountRoutes } = require("./fixtures");
const { registerMarketingTools } = require("../tools/marketing");
const { resetCaches } = require("../lib/activecampaign");

process.env.ACTIVECAMPAIGN_API_URL = "https://acme.api-us1.com";
process.env.ACTIVECAMPAIGN_API_KEY = "test-key";
process.env.ACTIVECAMPAIGN_EVENT_ACCOUNT_ID = "123456789";
process.env.ACTIVECAMPAIGN_EVENT_KEY = "event-key";

let server;
let state;
beforeEach(() => {
  resetCaches();
  state = account();
  server = createFakeServer();
  registerMarketingTools(server, { eventTracking: true });
});

const writes = (calls) => calls.filter((c) => c.method !== "GET");
const err = (res) => JSON.parse(res.text);

describe("tags", () => {
  const addRoute = {
    method: "POST",
    path: "/contactTags",
    reply: () => ({ status: 201, body: { contactTag: { id: "901" } } }),
  };
  const deleteRoute = {
    method: "DELETE",
    path: /^\/contactTags\/\d+$/,
    reply: () => ({ status: 200, body: {} }),
  };

  it("adds an existing tag by exact name, any case", async () => {
    const { calls } = mockFetch([...accountRoutes(state), addRoute]);
    const res = await server.call("activecampaign_add_tag", { tag: "VIP" });
    expect(writes(calls)[0].body).toEqual({ contactTag: { contact: "7", tag: "10" } });
    expect(res.data).toMatchObject({ tag: "vip", contactTagId: "901" });
  });

  it("refuses an unknown tag with similar names and does not create it", async () => {
    const { calls } = mockFetch([...accountRoutes(state), addRoute]);
    const res = await server.call("activecampaign_add_tag", { tag: "vip-2025" });
    expect(err(res).code).toBe("NOT_FOUND");
    expect(writes(calls)).toHaveLength(0);
  });

  it("refuses to tag someone who is not a contact", async () => {
    const { calls } = mockFetch([...accountRoutes(state), addRoute]);
    const res = await server.call(
      "activecampaign_add_tag",
      { tag: "vip" },
      asVerified("new@example.com"),
    );
    expect(err(res).code).toBe("NOT_FOUND");
    expect(err(res).message).toContain("activecampaign_update_contact");
    expect(writes(calls)).toHaveLength(0);
  });

  it("removes a tag by deleting the contact's association", async () => {
    const { calls } = mockFetch([...accountRoutes(state), deleteRoute]);
    const res = await server.call("activecampaign_remove_tag", { tag: "vip" });
    expect(writes(calls).map((c) => `${c.method} ${c.path}`)).toEqual(["DELETE /contactTags/900"]);
    expect(res.data.removed).toBe(true);
  });

  it("succeeds without change when the contact lacks the tag", async () => {
    const { calls } = mockFetch([...accountRoutes(state), deleteRoute]);
    const res = await server.call("activecampaign_remove_tag", { tag: "trial-user" });
    expect(res.data.removed).toBe(false);
    expect(writes(calls)).toHaveLength(0);
  });
});

describe("list subscriptions", () => {
  const listRoute = (reply = () => ({ status: 201, body: { contactList: {} } })) => ({
    method: "POST",
    path: "/contactLists",
    reply,
  });

  it("subscribes the contact to a list matched by name", async () => {
    const { calls } = mockFetch([...accountRoutes(state), listRoute()]);
    const res = await server.call("activecampaign_subscribe_to_list", { list: "partners" });
    expect(writes(calls)[0].body).toEqual({ contactList: { list: 3, contact: 7, status: 1 } });
    expect(res.data.summary).toBe("Subscribed ana@example.com to Partners.");
  });

  it("does nothing when already subscribed", async () => {
    const { calls } = mockFetch([...accountRoutes(state), listRoute()]);
    const res = await server.call("activecampaign_subscribe_to_list", { list: "Newsletter" });
    expect(res.data.alreadySubscribed).toBe(true);
    expect(writes(calls)).toHaveLength(0);
  });

  it("creates a new contact before subscribing", async () => {
    const routes = [
      ...accountRoutes(state),
      {
        method: "POST",
        path: "/contact/sync",
        reply: () => ({ status: 201, body: { contact: { id: "99" } } }),
      },
      listRoute(),
    ];
    const { calls } = mockFetch(routes);
    const res = await server.call(
      "activecampaign_subscribe_to_list",
      { list: "Newsletter" },
      asVerified("new@example.com"),
    );
    expect(writes(calls).map((c) => c.path)).toEqual(["/contact/sync", "/contactLists"]);
    expect(writes(calls)[1].body.contactList).toEqual({ list: 1, contact: 99, status: 1 });
    expect(res.data.contactCreated).toBe(true);
  });

  it("asks which list when the name is ambiguous", async () => {
    const { calls } = mockFetch([...accountRoutes(state), listRoute()]);
    const res = await server.call("activecampaign_subscribe_to_list", { list: "p" });
    expect(err(res).code).toBe("BAD_INPUT");
    expect(err(res).details.matches.map((m) => m.name)).toEqual(["Product updates", "Partners"]);
    expect(writes(calls)).toHaveLength(0);
  });

  it("explains when ActiveCampaign refuses to resubscribe", async () => {
    mockFetch([
      ...accountRoutes(state),
      listRoute(() => ({
        status: 422,
        body: { message: "Unsubscribed contact cannot be re-subscribed through API." },
      })),
    ]);
    const res = await server.call("activecampaign_subscribe_to_list", { list: "Product updates" });
    expect(err(res).code).toBe("PRECONDITION");
    expect(err(res).message).toContain("website form");
  });

  it("unsubscribes from every active list when no list is named", async () => {
    state.contactLists.push({ list: "3", status: "0" });
    const { calls } = mockFetch([...accountRoutes(state), listRoute()]);
    const res = await server.call("activecampaign_unsubscribe", {});
    expect(writes(calls).map((c) => c.body.contactList)).toEqual([
      { list: 1, contact: 7, status: 2 },
      { list: 3, contact: 7, status: 2 },
    ]);
    expect(res.data.unsubscribedFrom).toEqual(["Newsletter", "Partners"]);
    expect(res.data.summary).toContain("immediately");
  });

  it("treats 'all' as every list", async () => {
    const { calls } = mockFetch([...accountRoutes(state), listRoute()]);
    const res = await server.call("activecampaign_unsubscribe", { list: "all lists" });
    expect(writes(calls)).toHaveLength(1);
    expect(res.data.unsubscribedFrom).toEqual(["Newsletter"]);
  });

  it("does nothing for a list the contact already left", async () => {
    const { calls } = mockFetch([...accountRoutes(state), listRoute()]);
    const res = await server.call("activecampaign_unsubscribe", { list: "Product updates" });
    expect(res.data.summary).toContain("already unsubscribed");
    expect(writes(calls)).toHaveLength(0);
  });

  it("succeeds for an email that is not a contact", async () => {
    const { calls } = mockFetch([...accountRoutes(state), listRoute()]);
    const res = await server.call("activecampaign_unsubscribe", {}, asVerified("new@example.com"));
    expect(res.isError).toBe(false);
    expect(writes(calls)).toHaveLength(0);
  });

  it("says which lists were done when one fails halfway", async () => {
    state.contactLists.push({ list: "3", status: "1" });
    let n = 0;
    mockFetch([
      ...accountRoutes(state),
      listRoute(() => (++n === 1 ? { status: 200, body: {} } : { status: 403, body: {} })),
    ]);
    const res = await server.call("activecampaign_unsubscribe", {});
    expect(err(res).details).toEqual({ unsubscribedFrom: ["Newsletter"], failedOn: "Partners" });
  });

  it("records a subscription only on the verified customer's own word, not staff's or a visitor's", async () => {
    const { calls } = mockFetch([...accountRoutes(state), listRoute()]);
    for (const extra of [AS_STAFF, ANONYMOUS, asVerified("bo@example.com")]) {
      const res = await server.call(
        "activecampaign_subscribe_to_list",
        { email: "ana@example.com", list: "Partners" },
        extra,
      );
      expect(err(res).code).toBe("PRECONDITION");
    }
    expect(calls).toHaveLength(0);
  });

  it("lets staff unsubscribe a contact", async () => {
    const { calls } = mockFetch([...accountRoutes(state), listRoute()]);
    const res = await server.call(
      "activecampaign_unsubscribe",
      { email: "ana@example.com", list: "Newsletter" },
      AS_STAFF,
    );
    expect(res.data.unsubscribedFrom).toEqual(["Newsletter"]);
    expect(writes(calls)).toHaveLength(1);
  });

  it("refuses an anonymous visitor and points to the email's unsubscribe link", async () => {
    const { calls } = mockFetch([...accountRoutes(state), listRoute()]);
    const res = await server.call(
      "activecampaign_unsubscribe",
      { email: "ana@example.com" },
      ANONYMOUS,
    );
    expect(err(res).code).toBe("PRECONDITION");
    expect(err(res).message).toContain("unsubscribe link");
    expect(calls).toHaveLength(0);
  });
});

describe("activecampaign_track_event", () => {
  const trackRoute = (body = { success: 1, message: "Event spawned" }) => ({
    method: "POST",
    host: "trackcmp.net",
    path: "/event",
    reply: () => body,
  });

  it("posts the event as form data with the tracking credentials", async () => {
    const { calls } = mockFetch([...accountRoutes(state), trackRoute()]);
    const res = await server.call("activecampaign_track_event", {
      event: "requested_callback",
      event_data: "Plan: Pro",
    });
    expect(res.isError).toBe(false);
    const post = calls.find((c) => c.url.host === "trackcmp.net");
    expect(post.body).toEqual({
      actid: "123456789",
      key: "event-key",
      event: "requested_callback",
      eventdata: "Plan: Pro",
      visit: JSON.stringify({ email: "ana@example.com" }),
    });
    expect(post.init.headers["Api-Token"]).toBeUndefined();
  });

  it("reports a refused event", async () => {
    mockFetch([...accountRoutes(state), trackRoute({ success: 0, message: "Invalid key" })]);
    const res = await server.call("activecampaign_track_event", { event: "x" });
    expect(err(res).code).toBe("PROVIDER_REFUSED");
    expect(err(res).message).toContain("Invalid key");
  });

  it("needs an existing contact", async () => {
    const { calls } = mockFetch([...accountRoutes(state), trackRoute()]);
    const res = await server.call(
      "activecampaign_track_event",
      { event: "x" },
      asVerified("new@example.com"),
    );
    expect(err(res).code).toBe("NOT_FOUND");
    expect(calls.some((c) => c.url.host === "trackcmp.net")).toBe(false);
  });

  it("is not registered without tracking credentials", () => {
    const bare = createFakeServer();
    registerMarketingTools(bare);
    expect(bare.tools.has("activecampaign_track_event")).toBe(false);
  });
});
