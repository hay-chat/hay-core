import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch, asVerified, ANONYMOUS, AS_STAFF } = require("./harness");
const { account, accountRoutes } = require("./fixtures");
const { registerCrmTools, eventName } = require("../tools/crm");
const { resetCaches } = require("../lib/brevo");

process.env.BREVO_API_KEY = "xkeysib-test";

let server;
let state;
beforeEach(() => {
  resetCaches();
  state = account();
  server = createFakeServer();
  registerCrmTools(server);
});

const writes = (calls) => calls.filter((c) => c.method !== "GET");
const err = (res) => JSON.parse(res.text);

const dealRoute = () => ({
  method: "POST",
  path: "/crm/deals",
  reply: () => ({ status: 201, body: { id: "d77" } }),
});
const noteRoute = (reply = () => ({ status: 200, body: { id: "n1" } })) => ({
  method: "POST",
  path: "/crm/notes",
  reply,
});

describe("brevo_create_deal", () => {
  it("creates a deal in the named stage, linked to the contact, with a note", async () => {
    const { calls } = mockFetch([...accountRoutes(state), dealRoute(), noteRoute()]);
    const res = await server.call(
      "brevo_create_deal",
      {
        email: "ana@example.com",
        name: "Team plan, 20 seats",
        amount: "1.200,50",
        stage: "demo",
        note: "Wants <b>annual</b> billing",
      },
      AS_STAFF,
    );
    expect(res.isError).toBe(false);
    const [deal, note] = writes(calls);
    expect(deal.body).toEqual({
      name: "Team plan, 20 seats",
      attributes: { pipeline: "p1", deal_stage: "s2", amount: 1200.5 },
      linkedContactsIds: [7],
    });
    expect(note.body).toEqual({
      text: "Wants &lt;b&gt;annual&lt;/b&gt; billing",
      contactIds: [7],
      dealIds: ["d77"],
    });
    expect(res.data).toMatchObject({
      created: true,
      noteId: "n1",
      deal: { id: "d77", stage: "Demo scheduled" },
    });
    expect(res.data.summary).toContain("Sales → Demo scheduled");
  });

  it("returns the existing deal with the same name instead of creating another", async () => {
    const { calls } = mockFetch([...accountRoutes(state), dealRoute()]);
    const res = await server.call("brevo_create_deal", { name: " annual PLAN " });
    expect(res.data).toMatchObject({ created: false, deal: { id: "d50", stage: "New" } });
    expect(writes(calls)).toHaveLength(0);
  });

  it("creates the contact first when the email is new, defaulting to the first stage", async () => {
    const { calls } = mockFetch([
      ...accountRoutes(state),
      { method: "POST", path: "/contacts", reply: () => ({ status: 201, body: { id: 88 } }) },
      dealRoute(),
    ]);
    const res = await server.call(
      "brevo_create_deal",
      { name: "Demo" },
      asVerified("lead@example.com"),
    );
    expect(res.data.contactCreated).toBe(true);
    const [contact, deal] = writes(calls);
    expect(contact.body).toEqual({ email: "lead@example.com" });
    expect(deal.body.linkedContactsIds).toEqual([88]);
    expect(deal.body.attributes).toEqual({ pipeline: "p1", deal_stage: "s1" });
  });

  it("asks which pipeline when there are several, before any write", async () => {
    state.pipelines = [
      ...state.pipelines,
      { pipeline: "p2", pipeline_name: "Partners", stages: [{ id: "x", name: "New" }] },
    ];
    const { calls } = mockFetch([...accountRoutes(state), dealRoute()]);
    const res = await server.call("brevo_create_deal", { name: "Demo" });
    expect(err(res).code).toBe("BAD_INPUT");
    expect(err(res).message).toContain("Sales, Partners");
    expect(writes(calls)).toHaveLength(0);
  });

  it("refuses an unknown stage with the available ones", async () => {
    const { calls } = mockFetch([...accountRoutes(state), dealRoute()]);
    const res = await server.call(
      "brevo_create_deal",
      { email: "ana@example.com", name: "Demo", stage: "Negotiation" },
      AS_STAFF,
    );
    expect(err(res).code).toBe("NOT_FOUND");
    expect(err(res).message).toContain("Demo scheduled");
    expect(writes(calls)).toHaveLength(0);
  });

  it("keeps the deal when the note fails, and says not to create it again", async () => {
    const { calls } = mockFetch([
      ...accountRoutes(state),
      dealRoute(),
      noteRoute(() => ({
        status: 400,
        body: { code: "invalid_parameter", message: "text too long" },
      })),
    ]);
    const res = await server.call("brevo_create_deal", { name: "New deal", note: "hello" });
    expect(res.isError).toBe(false);
    expect(res.data).toMatchObject({ created: true, noteAdded: false });
    expect(res.data.next).toContain("Do not create the deal again");
    expect(writes(calls)).toHaveLength(2);
  });

  it("never replays the deal POST after a 5xx", async () => {
    const { calls } = mockFetch([
      ...accountRoutes(state),
      { method: "POST", path: "/crm/deals", reply: () => ({ status: 500, body: {} }) },
    ]);
    const res = await server.call("brevo_create_deal", { name: "New deal" });
    expect(err(res).code).toBe("OUTCOME_UNKNOWN");
    expect(writes(calls)).toHaveLength(1);
  });

  it("refuses an anonymous visitor", async () => {
    const { calls } = mockFetch(accountRoutes(state));
    const res = await server.call("brevo_create_deal", { name: "x" }, ANONYMOUS);
    expect(err(res).code).toBe("PRECONDITION");
    expect(calls).toHaveLength(0);
  });

  it("rejects an amount that is not a number", async () => {
    mockFetch(accountRoutes(state));
    const res = await server.call(
      "brevo_create_deal",
      { email: "ana@example.com", name: "x", amount: "lots" },
      AS_STAFF,
    );
    expect(err(res).code).toBe("BAD_INPUT");
  });

  it("starts a customer's deal at the first stage with no amount, whatever they ask", async () => {
    const { calls } = mockFetch([...accountRoutes(state), dealRoute()]);
    const res = await server.call("brevo_create_deal", { name: "Demo", stage: "demo", amount: 1 });
    expect(writes(calls)[0].body.attributes).toEqual({ pipeline: "p1", deal_stage: "s1" });
    expect(res.data.ignored).toEqual(["stage", "amount"]);
    expect(res.data.summary).toContain("the sales team sets those");
  });
});

describe("brevo_add_note", () => {
  it("adds a note to the contact", async () => {
    const { calls } = mockFetch([...accountRoutes(state), noteRoute()]);
    const res = await server.call("brevo_add_note", { note: "Line one\nLine two" });
    expect(writes(calls)[0].body).toEqual({ text: "Line one<br />Line two", contactIds: [7] });
    expect(res.data.noteId).toBe("n1");
  });

  it("attaches the note to one of the customer's deals by name", async () => {
    const { calls } = mockFetch([...accountRoutes(state), noteRoute()]);
    const res = await server.call("brevo_add_note", { note: "Call back Friday", deal: "annual" });
    expect(writes(calls)[0].body.dealIds).toEqual(["d50"]);
    expect(res.data.summary).toContain("Annual plan");
  });

  it("refuses a deal that is not the customer's", async () => {
    const { calls } = mockFetch([...accountRoutes(state), noteRoute()]);
    const res = await server.call("brevo_add_note", { note: "x", deal: "someone else's deal" });
    expect(err(res).code).toBe("NOT_FOUND");
    expect(writes(calls)).toHaveLength(0);
  });

  it("needs an existing contact", async () => {
    const { calls } = mockFetch(accountRoutes(state));
    const res = await server.call("brevo_add_note", { note: "x" }, asVerified("new@example.com"));
    expect(err(res).code).toBe("NOT_FOUND");
    expect(writes(calls)).toHaveLength(0);
  });

  it("refuses an empty note", async () => {
    mockFetch(accountRoutes(state));
    expect(err(await server.call("brevo_add_note", { note: "  " })).code).toBe("BAD_INPUT");
  });

  it("maps a permission error to SCOPE_MISSING", async () => {
    mockFetch([
      ...accountRoutes(state),
      noteRoute(() => ({ status: 403, body: { code: "permission_denied", message: "no CRM" } })),
    ]);
    expect(err(await server.call("brevo_add_note", { note: "x" })).code).toBe("SCOPE_MISSING");
  });
});

describe("brevo_track_event", () => {
  it("posts the event for the contact id with normalised names", async () => {
    const { calls } = mockFetch([
      ...accountRoutes(state),
      { method: "POST", path: "/events", reply: () => ({ status: 204, body: null }) },
    ]);
    const res = await server.call("brevo_track_event", {
      event: "Requested callback!",
      properties: { "preferred time": "morning", seats: 20 },
    });
    expect(writes(calls)[0].body).toEqual({
      event_name: "Requested_callback",
      identifiers: { contact_id: 7 },
      event_properties: { preferred_time: "morning", seats: 20 },
    });
    expect(res.data.event).toBe("Requested_callback");
  });

  it("needs an existing contact and never creates one", async () => {
    const { calls } = mockFetch(accountRoutes(state));
    const res = await server.call(
      "brevo_track_event",
      { event: "x" },
      asVerified("new@example.com"),
    );
    expect(err(res).code).toBe("NOT_FOUND");
    expect(writes(calls)).toHaveLength(0);
  });

  it("refuses an empty event name", () => {
    expect(() => eventName("!!!")).toThrow();
  });

  it("relays Brevo's validation message", async () => {
    mockFetch([
      ...accountRoutes(state),
      {
        method: "POST",
        path: "/events",
        reply: () => ({
          status: 400,
          body: { code: "invalid_parameter", message: "event_name is invalid" },
        }),
      },
    ]);
    const res = await server.call("brevo_track_event", { event: "x" });
    expect(err(res)).toMatchObject({
      code: "BAD_INPUT",
      message: "Brevo refused: event_name is invalid",
    });
  });
});
