import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch, writes, verified, NOBODY } = require("./harness");
const { mailchimpRoutes, addMember, hash, NEWSLETTER } = require("./fixtures");
const { registerContactTools, buildMergeFields, activityFilters } = require("../tools/contacts");
const { registerAudienceTools } = require("../tools/audiences");
const { resetCaches } = require("../lib/mailchimp");

const ANA = "ana@example.com";
const AS_ANA = verified({ email: ANA });

let server;
beforeEach(() => {
  process.env.MAILCHIMP_ACCESS_TOKEN = "test-token";
  process.env.MAILCHIMP_DC = "us6";
  delete process.env.MAILCHIMP_DEFAULT_AUDIENCE;
  resetCaches();
  server = createFakeServer();
  registerAudienceTools(server);
  registerContactTools(server);
});
afterEach(() => {
  delete process.env.MAILCHIMP_DEFAULT_AUDIENCE;
});

describe("mailchimp_list_audiences", () => {
  it("lists audiences with double opt-in and the signup form, on the account's data center", async () => {
    const { calls } = mockFetch(mailchimpRoutes({}));
    const res = await server.call("mailchimp_list_audiences");
    expect(res.isError).toBe(false);
    expect(res.data.audiences).toEqual([
      {
        id: "L1",
        name: "Newsletter",
        members: 120,
        doubleOptIn: true,
        signupFormUrl: "http://eepurl.com/news",
      },
      {
        id: "L2",
        name: "Customers",
        members: 40,
        doubleOptIn: false,
        signupFormUrl: "http://eepurl.com/cust",
      },
    ]);
    expect(res.data.summary).toBe("2 audiences: Newsletter, Customers.");
    expect(calls[0].url.host).toBe("us6.api.mailchimp.com");
    expect(calls[0].init.headers.Authorization).toBe("Bearer test-token");
  });
});

describe("mailchimp_get_subscriber", () => {
  it("searches every audience and returns status, tags and non-empty fields", async () => {
    const state = {};
    addMember(state, "L1", ANA, "subscribed");
    addMember(state, "L2", ANA, "unsubscribed", { unsubscribe_reason: "Too many emails" });
    mockFetch(mailchimpRoutes(state));
    const res = await server.call("mailchimp_get_subscriber", { email: " Ana@Example.com " });
    expect(res.isError).toBe(false);
    expect(res.data.contacts).toHaveLength(2);
    expect(res.data.contacts[0]).toMatchObject({
      audience: "Newsletter",
      status: "subscribed",
      name: "Ana Silva",
      tags: ["VIP"],
      mergeFields: { FNAME: "Ana", LNAME: "Silva" },
    });
    expect(res.data.contacts[1].unsubscribeReason).toBe("Too many emails");
    expect(res.data.summary).toBe(
      "Newsletter: subscribed to marketing emails; tags VIP. Customers: unsubscribed from marketing emails; tags VIP.",
    );
  });

  it("uses the verified customer's own email when none is given", async () => {
    const state = {};
    addMember(state, "L1", ANA, "pending");
    const { calls } = mockFetch(mailchimpRoutes(state));
    const res = await server.call("mailchimp_get_subscriber", {}, AS_ANA);
    expect(res.data.contacts[0].status).toBe("pending");
    expect(calls.some((c) => c.path === `/lists/L1/members/${hash(ANA)}`)).toBe(true);
  });

  it("refuses another person's email for a verified customer, before any request", async () => {
    const { calls } = mockFetch(mailchimpRoutes({}));
    const res = await server.call("mailchimp_get_subscriber", { email: "bob@example.com" }, AS_ANA);
    expect(res.error.code).toBe("PRECONDITION");
    expect(res.error.message).toContain("not the verified customer");
    expect(calls).toHaveLength(0);
  });

  it("refuses an unverified caller", async () => {
    const { calls } = mockFetch(mailchimpRoutes({}));
    const res = await server.call("mailchimp_get_subscriber", { email: ANA }, NOBODY);
    expect(res.error.code).toBe("PRECONDITION");
    expect(calls).toHaveLength(0);
  });

  it("says NOT_FOUND and points to subscribing when the email is on no audience", async () => {
    mockFetch(mailchimpRoutes({}));
    const res = await server.call("mailchimp_get_subscriber", { email: ANA });
    expect(res.error.code).toBe("NOT_FOUND");
    expect(res.error.message).toContain("mailchimp_subscribe_contact");
  });

  it("maps a revoked token to AUTH_FAILED with a reconnect hint", async () => {
    mockFetch([
      {
        method: "GET",
        path: "/lists",
        reply: () => ({ status: 401, body: { title: "API Key Invalid", status: 401 } }),
      },
    ]);
    const res = await server.call("mailchimp_get_subscriber", { email: ANA });
    expect(res.error.code).toBe("AUTH_FAILED");
    expect(res.error.message).toContain("reconnected");
  });

  it("maps a role that may not read contacts to SCOPE_MISSING", async () => {
    mockFetch([
      {
        method: "GET",
        path: "/lists",
        reply: () => ({
          status: 403,
          body: { title: "Forbidden", status: 403, detail: "User does not have access" },
        }),
      },
    ]);
    const res = await server.call("mailchimp_get_subscriber", { email: ANA });
    expect(res.error.code).toBe("SCOPE_MISSING");
    expect(res.error.message).toContain("User does not have access");
  });
});

describe("mailchimp_subscribe_contact", () => {
  it("adds a new contact as pending on a double opt-in audience, with mapped fields", async () => {
    const state = {};
    const { calls } = mockFetch(mailchimpRoutes(state));
    const res = await server.call("mailchimp_subscribe_contact", {
      email: ANA,
      audience: "newsletter",
      firstName: "Ana",
      fields: { birthday: "03/14" },
    });
    expect(res.isError).toBe(false);
    expect(res.data.status).toBe("PENDING_CONFIRMATION");
    expect(res.data.summary).toContain("confirmation link");
    expect(state.puts).toEqual([
      {
        listId: "L1",
        body: {
          email_address: ANA,
          status_if_new: "pending",
          merge_fields: { FNAME: "Ana", BIRTHDAY: "03/14" },
        },
      },
    ]);
    expect(writes(calls)).toEqual([`PUT /lists/L1/members/${hash(ANA)}`]);
  });

  it("subscribes the verified customer straight away on a single opt-in audience", async () => {
    const state = {};
    mockFetch(mailchimpRoutes(state));
    const res = await server.call("mailchimp_subscribe_contact", { audience: "Customers" }, AS_ANA);
    expect(res.data.status).toBe("SUBSCRIBED");
    expect(state.puts[0].body).toEqual({ email_address: ANA, status_if_new: "subscribed" });
  });

  it("asks the address's owner to confirm when staff sign it up, even on single opt-in", async () => {
    const state = {};
    mockFetch(mailchimpRoutes(state));
    const res = await server.call("mailchimp_subscribe_contact", {
      email: ANA,
      audience: "Customers",
    });
    expect(res.data.status).toBe("PENDING_CONFIRMATION");
    expect(state.puts[0].body).toEqual({ email_address: ANA, status_if_new: "pending" });
  });

  it("never re-subscribes an unsubscribed contact: returns the signup form, writes nothing", async () => {
    const state = {};
    addMember(state, "L1", ANA, "unsubscribed");
    const { calls } = mockFetch(mailchimpRoutes(state));
    const res = await server.call(
      "mailchimp_subscribe_contact",
      { audience: "Newsletter", firstName: "Ana" },
      AS_ANA,
    );
    expect(res.data.status).toBe("SIGNUP_FORM");
    expect(res.data.signupFormUrl).toBe(NEWSLETTER.subscribe_url_short);
    expect(res.data.summary).toContain("http://eepurl.com/news");
    expect(writes(calls)).toEqual([]);
  });

  it("sends a bounced (cleaned) address to the signup form too", async () => {
    const state = {};
    addMember(state, "L2", ANA, "cleaned");
    const { calls } = mockFetch(mailchimpRoutes(state));
    const res = await server.call("mailchimp_subscribe_contact", {
      email: ANA,
      audience: "Customers",
    });
    expect(res.data.status).toBe("SIGNUP_FORM");
    expect(res.data.summary).toContain("bounced");
    expect(writes(calls)).toEqual([]);
  });

  it("only updates the fields of an already subscribed contact", async () => {
    const state = {};
    addMember(state, "L2", ANA, "subscribed");
    mockFetch(mailchimpRoutes(state));
    const res = await server.call(
      "mailchimp_subscribe_contact",
      { audience: "Customers", lastName: "Souza" },
      AS_ANA,
    );
    expect(res.data.status).toBe("ALREADY_SUBSCRIBED");
    expect(state.patches).toEqual([{ listId: "L2", body: { merge_fields: { LNAME: "Souza" } } }]);
    expect(state.puts).toEqual([]);
  });

  it("asks a pending contact to confirm and writes nothing when no field is given", async () => {
    const state = {};
    addMember(state, "L1", ANA, "pending");
    const { calls } = mockFetch(mailchimpRoutes(state));
    const res = await server.call("mailchimp_subscribe_contact", {
      email: ANA,
      audience: "Newsletter",
    });
    expect(res.data.status).toBe("PENDING_CONFIRMATION");
    expect(writes(calls)).toEqual([]);
  });

  it("re-adds an archived contact as pending, even on a single opt-in audience", async () => {
    const state = {};
    addMember(state, "L2", ANA, "archived");
    mockFetch(mailchimpRoutes(state));
    const res = await server.call("mailchimp_subscribe_contact", {
      email: ANA,
      audience: "Customers",
    });
    expect(res.data.status).toBe("PENDING_CONFIRMATION");
    expect(state.puts[0].body).toEqual({ email_address: ANA, status: "pending" });
  });

  it("does not change or describe someone else's existing contact for an unverified caller", async () => {
    const state = {};
    addMember(state, "L1", ANA, "subscribed");
    const { calls } = mockFetch(mailchimpRoutes(state));
    const res = await server.call(
      "mailchimp_subscribe_contact",
      { email: ANA, audience: "Newsletter", firstName: "Eve" },
      NOBODY,
    );
    expect(res.data.status).toBe("CONFIRMATION_REQUESTED");
    expect(res.text).not.toContain("Silva");
    expect(writes(calls)).toEqual([]);
  });

  it("answers a caller who does not own the address the same whether or not it is on the audience", async () => {
    const answer = async (status, who) => {
      const state = {};
      if (status) addMember(state, "L2", ANA, status);
      mockFetch(mailchimpRoutes(state));
      const res = await server.call(
        "mailchimp_subscribe_contact",
        { email: ANA, audience: "Customers" },
        who,
      );
      return { text: res.text, puts: state.puts || [], patches: state.patches || [] };
    };
    for (const who of [NOBODY, verified({ email: "eve@example.com" })]) {
      const results = [];
      for (const status of [null, "subscribed", "unsubscribed", "pending", "cleaned", "archived"]) {
        results.push(await answer(status, who));
      }
      expect(new Set(results.map((r) => r.text)).size).toBe(1);
      // Only a new address is written, and only as pending: its owner must confirm.
      expect(results[0].puts.map((p) => p.body)).toEqual([{ email_address: ANA, status_if_new: "pending" }]);
      for (const r of results.slice(1)) expect([...r.puts, ...r.patches]).toEqual([]);
    }
  });

  it("lets an unverified visitor sign up a new address, pending its owner's confirmation", async () => {
    const state = {};
    mockFetch(mailchimpRoutes(state));
    const res = await server.call(
      "mailchimp_subscribe_contact",
      { email: "new@example.com", audience: "Customers" },
      NOBODY,
    );
    expect(res.data.status).toBe("CONFIRMATION_REQUESTED");
    expect(state.puts[0].body).toEqual({ email_address: "new@example.com", status_if_new: "pending" });
  });

  it("turns Mailchimp's compliance refusal into the signup form answer", async () => {
    const state = {
      fail: {
        PUT: {
          status: 400,
          body: {
            title: "Forgotten Email Not Subscribed",
            status: 400,
            detail: "was permanently deleted",
          },
        },
      },
    };
    mockFetch(mailchimpRoutes(state));
    const res = await server.call("mailchimp_subscribe_contact", {
      email: ANA,
      audience: "Newsletter",
    });
    expect(res.data.status).toBe("SIGNUP_FORM");
  });

  it("refuses a field the audience does not have, listing its fields, before writing", async () => {
    const { calls } = mockFetch(mailchimpRoutes({}));
    const res = await server.call("mailchimp_subscribe_contact", {
      email: ANA,
      audience: "Newsletter",
      fields: { "Shoe size": "42" },
    });
    expect(res.error.code).toBe("BAD_INPUT");
    expect(res.error.message).toContain("First Name (FNAME)");
    expect(writes(calls)).toEqual([]);
  });

  it("asks which audience when there are several and no default", async () => {
    const { calls } = mockFetch(mailchimpRoutes({}));
    const res = await server.call("mailchimp_subscribe_contact", { email: ANA });
    expect(res.error.code).toBe("BAD_INPUT");
    expect(res.error.details.audiences.map((a) => a.name)).toEqual(["Newsletter", "Customers"]);
    expect(writes(calls)).toEqual([]);
  });

  it("uses the merchant's default audience", async () => {
    process.env.MAILCHIMP_DEFAULT_AUDIENCE = "Customers";
    const state = {};
    mockFetch(mailchimpRoutes(state));
    const res = await server.call("mailchimp_subscribe_contact", { email: ANA });
    expect(res.data.audience).toBe("Customers");
  });

  it("reports an unknown audience with the real ones", async () => {
    mockFetch(mailchimpRoutes({}));
    const res = await server.call("mailchimp_subscribe_contact", {
      email: ANA,
      audience: "VIP club",
    });
    expect(res.error.code).toBe("NOT_FOUND");
    expect(res.error.message).toContain("Newsletter, Customers");
  });

  it("does not replay a PUT that failed with a 5xx (OUTCOME_UNKNOWN)", async () => {
    const state = {
      fail: { PUT: { status: 503, body: { title: "Service Unavailable", status: 503 } } },
    };
    const { calls } = mockFetch(mailchimpRoutes(state));
    const res = await server.call("mailchimp_subscribe_contact", {
      email: ANA,
      audience: "Customers",
    });
    expect(res.error.code).toBe("OUTCOME_UNKNOWN");
    expect(writes(calls)).toHaveLength(1);
  });

  it("refuses an invalid email", async () => {
    mockFetch(mailchimpRoutes({}));
    const res = await server.call("mailchimp_subscribe_contact", { email: "ana at example" });
    expect(res.error.code).toBe("BAD_INPUT");
  });
});

describe("mailchimp_unsubscribe_contact", () => {
  it("unsubscribes the verified customer from every audience they are subscribed to", async () => {
    const state = {};
    addMember(state, "L1", ANA, "subscribed");
    addMember(state, "L2", ANA, "pending");
    mockFetch(mailchimpRoutes(state));
    const res = await server.call("mailchimp_unsubscribe_contact", {}, AS_ANA);
    expect(res.data.status).toBe("UNSUBSCRIBED");
    expect(res.data.unsubscribedFrom).toEqual(["Newsletter", "Customers"]);
    expect(state.patches).toEqual([
      { listId: "L1", body: { status: "unsubscribed" } },
      { listId: "L2", body: { status: "unsubscribed" } },
    ]);
  });

  it("only touches the audience asked for", async () => {
    const state = {};
    addMember(state, "L1", ANA, "subscribed");
    addMember(state, "L2", ANA, "subscribed");
    mockFetch(mailchimpRoutes(state));
    const res = await server.call("mailchimp_unsubscribe_contact", { audience: "news" }, AS_ANA);
    expect(res.data.unsubscribedFrom).toEqual(["Newsletter"]);
    expect(state.patches.map((p) => p.listId)).toEqual(["L1"]);
  });

  it("writes nothing when the contact is not subscribed anywhere", async () => {
    const state = {};
    addMember(state, "L1", ANA, "unsubscribed");
    const { calls } = mockFetch(mailchimpRoutes(state));
    const res = await server.call("mailchimp_unsubscribe_contact", {}, AS_ANA);
    expect(res.data.status).toBe("NOT_SUBSCRIBED");
    expect(writes(calls)).toEqual([]);
  });

  it("refuses an unverified caller and someone else's email", async () => {
    const { calls } = mockFetch(mailchimpRoutes({}));
    expect(
      (await server.call("mailchimp_unsubscribe_contact", { email: ANA }, NOBODY)).error.code,
    ).toBe("PRECONDITION");
    expect(
      (await server.call("mailchimp_unsubscribe_contact", { email: "bob@example.com" }, AS_ANA))
        .error.code,
    ).toBe("PRECONDITION");
    expect(calls).toHaveLength(0);
  });

  it("says NOT_FOUND when the email is on no audience", async () => {
    mockFetch(mailchimpRoutes({}));
    const res = await server.call("mailchimp_unsubscribe_contact", {}, AS_ANA);
    expect(res.error.code).toBe("NOT_FOUND");
  });

  it("reports a partial failure with what was done", async () => {
    const state = {
      fail: {
        PATCH: {
          L2: { status: 400, body: { title: "Invalid Resource", status: 400, detail: "nope" } },
        },
      },
    };
    addMember(state, "L1", ANA, "subscribed");
    addMember(state, "L2", ANA, "subscribed");
    mockFetch(mailchimpRoutes(state));
    const res = await server.call("mailchimp_unsubscribe_contact", {}, AS_ANA);
    expect(res.data.status).toBe("PARTLY_UNSUBSCRIBED");
    expect(res.data.unsubscribedFrom).toEqual(["Newsletter"]);
    expect(res.data.failed[0].audience).toBe("Customers");
  });
});

describe("mailchimp_update_tags", () => {
  it("adds new tags and removes existing ones by the contact's own spelling", async () => {
    const state = {};
    addMember(state, "L1", ANA, "subscribed");
    mockFetch(mailchimpRoutes(state));
    const res = await server.call(
      "mailchimp_update_tags",
      { add: ["wholesale", "vip "], remove: ["vip", "gone"] },
      AS_ANA,
    );
    expect(res.isError).toBe(false);
    expect(state.tagPosts).toEqual([
      {
        listId: "L1",
        body: {
          tags: [
            { name: "wholesale", status: "active" },
            { name: "VIP", status: "inactive" },
          ],
          is_syncing: false,
        },
      },
    ]);
    expect(res.data.summary).toBe(
      "ana@example.com on Newsletter: added wholesale; removed VIP; already had vip; did not have gone.",
    );
  });

  it("asks which audience when the contact is on several", async () => {
    const state = {};
    addMember(state, "L1", ANA, "subscribed");
    addMember(state, "L2", ANA, "subscribed");
    const { calls } = mockFetch(mailchimpRoutes(state));
    const res = await server.call("mailchimp_update_tags", { add: ["x"] }, AS_ANA);
    expect(res.error.code).toBe("BAD_INPUT");
    expect(writes(calls)).toEqual([]);
  });

  it("prefers the default audience when the contact is on several", async () => {
    process.env.MAILCHIMP_DEFAULT_AUDIENCE = "L2";
    const state = {};
    addMember(state, "L1", ANA, "subscribed");
    addMember(state, "L2", ANA, "subscribed");
    mockFetch(mailchimpRoutes(state));
    const res = await server.call("mailchimp_update_tags", { add: ["x"] }, AS_ANA);
    expect(res.data.audience).toBe("Customers");
  });

  it("says NOT_FOUND when the contact is not on the audience asked for", async () => {
    mockFetch(mailchimpRoutes({}));
    const res = await server.call(
      "mailchimp_update_tags",
      { audience: "Newsletter", add: ["x"] },
      AS_ANA,
    );
    expect(res.error.code).toBe("NOT_FOUND");
  });

  it("needs at least one tag and a verified caller", async () => {
    mockFetch(mailchimpRoutes({}));
    expect((await server.call("mailchimp_update_tags", {}, AS_ANA)).error.code).toBe("BAD_INPUT");
    expect(
      (await server.call("mailchimp_update_tags", { email: ANA, add: ["x"] }, NOBODY)).error.code,
    ).toBe("PRECONDITION");
  });
});

describe("mailchimp_get_contact_activity", () => {
  it("returns recent events filtered by the kinds asked for", async () => {
    const state = {};
    addMember(state, "L1", ANA, "subscribed");
    const { calls } = mockFetch(mailchimpRoutes(state));
    const res = await server.call(
      "mailchimp_get_contact_activity",
      { types: ["Opens", "whatever"], limit: 5 },
      AS_ANA,
    );
    expect(res.data.activity).toEqual([
      { type: "open", at: "2026-11-20T09:00:00+00:00", campaign: "Black Friday" },
    ]);
    expect(res.data.summary).toContain('latest: open of "Black Friday" on 2026-11-20');
    const feed = calls.find((c) => c.path.endsWith("/activity-feed"));
    expect(feed.query.get("activity_filters")).toBe("open");
    expect(feed.query.get("count")).toBe("5");
  });

  it("refuses an unverified caller", async () => {
    mockFetch(mailchimpRoutes({}));
    const res = await server.call("mailchimp_get_contact_activity", { email: ANA }, NOBODY);
    expect(res.error.code).toBe("PRECONDITION");
  });

  it("never shows the team's notes to the customer", async () => {
    const state = {};
    addMember(state, "L1", ANA, "subscribed", { vip: true });
    const note = { activity_type: "note", created_at_timestamp: "2026-11-21T09:00:00+00:00", note_text: "Refund abuser" };
    const routes = mailchimpRoutes(state).map((r) =>
      String(r.path).includes("activity-feed") ? { ...r, reply: () => ({ activity: [note] }) } : r,
    );
    const { calls } = mockFetch(routes);
    const all = await server.call("mailchimp_get_contact_activity", {}, AS_ANA);
    expect(all.data.activity).toEqual([]);
    expect(all.text).not.toContain("Refund abuser");
    const notes = await server.call("mailchimp_get_contact_activity", { types: ["notes"] }, AS_ANA);
    expect(notes.data.activity).toEqual([]);
    expect(calls.filter((c) => c.path.endsWith("/activity-feed"))).toHaveLength(1);
    const profile = await server.call("mailchimp_get_subscriber", {}, AS_ANA);
    expect(profile.data.contacts[0]).not.toHaveProperty("vip");
    const staff = await server.call("mailchimp_get_contact_activity", { email: ANA });
    expect(staff.data.activity[0].note).toBe("Refund abuser");
  });
});

describe("helpers", () => {
  it("maps convenience args to existing merge tags and reports the ones the audience lacks", () => {
    const defs = [{ tag: "FNAME", name: "First Name" }];
    expect(buildMergeFields(defs, { firstName: " Ana ", phone: "123" })).toEqual({
      values: { FNAME: "Ana" },
      skipped: ["phone"],
    });
  });

  it("maps activity synonyms and drops unknown kinds", () => {
    expect(activityFilters(["Clicked", "unsubscribe", "emails", "???"])).toEqual([
      "click",
      "unsub",
      "sent",
    ]);
  });
});
