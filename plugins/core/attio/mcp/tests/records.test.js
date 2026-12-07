/**
 * attio_add_note, attio_create_task and attio_find_or_create_company against a
 * stubbed Attio.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch, verified, NOBODY } = require("./harness");
const { registerRecordTools } = require("../tools/records");
const { registerCompanyTools } = require("../tools/companies");
const { resetCaches } = require("../lib/attio");
const F = require("./fixtures");

let server;
beforeEach(() => {
  process.env.ATTIO_ACCESS_TOKEN = "tok";
  delete process.env.ATTIO_DEFAULT_OWNER_EMAIL;
  resetCaches();
  server = createFakeServer();
  registerRecordTools(server);
  registerCompanyTools(server);
});

const error = (res) => JSON.parse(res.text);
const writes = (calls) => calls.filter((c) => c.method !== "GET" && !c.path.endsWith("/query"));
const ANA = verified({ email: "ana@acme.com" });
const noteRoute = {
  method: "POST",
  path: "/v2/notes",
  reply: () => F.ok({ id: { note_id: "n1" } }),
};
const taskRoute = {
  method: "POST",
  path: "/v2/tasks",
  reply: () => F.ok({ id: { task_id: "t1" } }),
};

describe("attio_add_note", () => {
  it("adds a note on the person for any visitor, without revealing who they are", async () => {
    const { calls } = mockFetch(F.routes([noteRoute]));
    const res = await server.call(
      "attio_add_note",
      { email: "ana@acme.com", content: "Asked about SSO.\nWill decide next week." },
      NOBODY,
    );
    expect(res.isError).toBe(false);
    expect(writes(calls)[0].body.data).toMatchObject({
      parent_object: "people",
      parent_record_id: F.PERSON_ID,
      title: "Asked about SSO.",
      format: "plaintext",
    });
    expect(writes(calls)[0].body.data.content).toMatch(
      /^\[Unverified chat input.*\]\n\nAsked about SSO\.\nWill decide next week\.$/s,
    );
    expect(res.text).not.toMatch(/Ana|p-ana/);
    expect(res.data.summary).toBe("Added the note to the customer's record in Attio.");
  });

  it("answers an unverified visitor the same whether or not anyone has the email", async () => {
    const newPerson = {
      method: "PUT",
      path: "/v2/objects/people/records",
      reply: () => F.ok(F.person({ id: "p-new", emails: ["x@new.io"], phones: [] })),
    };
    const answers = [];
    for (const people of [[], [F.person({ emails: ["x@new.io"] })]]) {
      const { calls } = mockFetch(F.routes([noteRoute, taskRoute, newPerson], { people }));
      const note = await server.call(
        "attio_add_note",
        { email: "x@new.io", content: "Call me" },
        NOBODY,
      );
      const task = await server.call(
        "attio_create_task",
        { email: "x@new.io", content: "Call back" },
        NOBODY,
      );
      answers.push([note.text, task.text]);
      const task_ = writes(calls).find((c) => c.path === "/v2/tasks");
      expect(task_.body.data.content).toBe("[Unverified chat input] Call back");
    }
    expect(answers[0]).toEqual(answers[1]);
  });

  it("asks an unverified visitor for a phone's country before looking anyone up", async () => {
    const { calls } = mockFetch(F.routes([noteRoute]));
    const res = await server.call(
      "attio_add_note",
      { phone: "11 98765-4321", content: "x" },
      NOBODY,
    );
    expect(error(res)).toMatchObject({ code: "BAD_INPUT", details: { field: "phone" } });
    expect(calls).toEqual([]);
  });

  it("puts the note on the verified customer's deal by name", async () => {
    const { calls } = mockFetch(F.routes([noteRoute]));
    const res = await server.call(
      "attio_add_note",
      { email: "ana@acme.com", deal: "annual", content: "Discount promised" },
      ANA,
    );
    expect(writes(calls)[0].body.data).toMatchObject({
      parent_object: "deals",
      parent_record_id: F.DEAL_ID,
    });
    expect(res.data.summary).toBe('Added the note to the deal "Acme – annual plan" in Attio.');
  });

  it("refuses naming a deal for an unverified visitor, and a deal of someone else", async () => {
    const { calls } = mockFetch(
      F.routes([noteRoute], { deals: [F.deal(), F.deal({ id: "d-x", people: ["p-other"] })] }),
    );
    const anon = await server.call(
      "attio_add_note",
      { email: "ana@acme.com", deal_id: F.DEAL_ID, content: "x" },
      NOBODY,
    );
    expect(error(anon).code).toBe("PRECONDITION");
    const notHers = await server.call(
      "attio_add_note",
      { email: "ana@acme.com", deal_id: "d-x", content: "x" },
      ANA,
    );
    expect(error(notHers).code).toBe("PRECONDITION");
    expect(writes(calls)).toEqual([]);
  });

  it("says how to proceed when nobody has that email", async () => {
    const { calls } = mockFetch(F.routes([noteRoute]));
    const res = await server.call("attio_add_note", { email: "new@visitor.com", content: "x" });
    expect(error(res).code).toBe("NOT_FOUND");
    expect(error(res).message).toMatch(/attio_add_to_list/);
    expect(writes(calls)).toEqual([]);
  });

  it("asks for the text", async () => {
    mockFetch(F.routes());
    const res = await server.call("attio_add_note", { email: "ana@acme.com", content: "  " });
    expect(error(res)).toMatchObject({ code: "BAD_INPUT", details: { field: "content" } });
  });
});

describe("attio_create_task", () => {
  it("creates a task linked to the person and deal, assigned to the deal owner", async () => {
    const { calls } = mockFetch(F.routes([taskRoute]));
    const res = await server.call(
      "attio_create_task",
      {
        email: "ana@acme.com",
        deal: "annual",
        content: "Call Ana about the annual plan",
        due_date: "2026-12-24",
        due_time: "3pm",
        time_zone: "America/Sao_Paulo",
      },
      ANA,
    );
    expect(res.isError).toBe(false);
    expect(writes(calls)[0].body).toEqual({
      data: {
        content: "Call Ana about the annual plan",
        format: "plaintext",
        deadline_at: "2026-12-24T18:00:00.000Z",
        is_completed: false,
        linked_records: [
          { target_object: "people", target_record_id: F.PERSON_ID },
          { target_object: "deals", target_record_id: F.DEAL_ID },
        ],
        assignees: [{ referenced_actor_type: "workspace-member", referenced_actor_id: "wm-sales" }],
      },
    });
    expect(res.data.summary).toBe(
      'Created the task "Call Ana about the annual plan" due 2026-12-24 15:00 America/Sao_Paulo on Ana Lima (deal "Acme – annual plan").',
    );
  });

  it("assigns the default owner and allows no deadline", async () => {
    process.env.ATTIO_DEFAULT_OWNER_EMAIL = "sales@shop.com";
    const { calls } = mockFetch(F.routes([taskRoute]));
    const res = await server.call(
      "attio_create_task",
      { phone: "+55 11 98765-4321", content: "Send the quote" },
      NOBODY,
    );
    expect(writes(calls)[0].body.data).toMatchObject({
      deadline_at: null,
      assignees: [{ workspace_member_email_address: "sales@shop.com" }],
    });
    expect(res.data.summary).toBe(`Created the task "Send the quote" on the customer's record.`);
  });

  it("rejects an unreadable date before calling Attio", async () => {
    const { calls } = mockFetch(F.routes([taskRoute]));
    const res = await server.call("attio_create_task", {
      email: "ana@acme.com",
      content: "x",
      due_date: "someday",
    });
    expect(error(res)).toMatchObject({ code: "BAD_INPUT", details: { field: "due_date" } });
    expect(calls).toEqual([]);
  });

  it("maps a missing scope to SCOPE_MISSING", async () => {
    mockFetch(
      F.routes([
        {
          method: "POST",
          path: "/v2/tasks",
          reply: () => ({
            status: 403,
            body: {
              status_code: 403,
              type: "auth_error",
              code: "forbidden",
              message: "Missing scope task:read-write",
            },
          }),
        },
      ]),
    );
    const res = await server.call("attio_create_task", { email: "ana@acme.com", content: "x" });
    expect(error(res).code).toBe("SCOPE_MISSING");
    expect(error(res).message).toMatch(/task:read-write/);
  });
});

describe("attio_find_or_create_company", () => {
  it("creates a company by domain from a pasted URL", async () => {
    const { calls } = mockFetch(
      F.routes([
        {
          method: "PUT",
          path: "/v2/objects/companies/records",
          reply: () => F.ok(F.company({ id: "c-new", name: "New Co", domains: ["new.io"] })),
        },
      ]),
    );
    const res = await server.call(
      "attio_find_or_create_company",
      { domain: "https://www.New.io/pricing", name: "New Co" },
      NOBODY,
    );
    expect(writes(calls)[0]).toMatchObject({
      method: "PUT",
      body: { data: { values: { domains: ["new.io"], name: "New Co" } } },
    });
    expect(Object.fromEntries(writes(calls)[0].query)).toEqual({ matching_attribute: "domains" });
    expect(res.data).toEqual({
      company: { domain: "new.io" },
      summary: "The company with the domain new.io is on record in Attio.",
    });
  });

  it("shows an existing company to a verified customer on its domain, not to a visitor", async () => {
    const { calls } = mockFetch(F.routes());
    const own = await server.call("attio_find_or_create_company", { domain: "ana@acme.com" }, ANA);
    expect(own.data.company).toMatchObject({ id: F.COMPANY_ID, name: "Acme Ltd" });
    const anon = await server.call("attio_find_or_create_company", { domain: "acme.com" }, NOBODY);
    expect(anon.data).toEqual({
      company: { domain: "acme.com" },
      summary: "The company with the domain acme.com is on record in Attio.",
    });
    expect(anon.text).not.toMatch(/Acme Ltd|c-acme/);
    const staff = await server.call("attio_find_or_create_company", { domain: "acme.com" });
    expect(staff.data).toMatchObject({ created: false, company: { name: "Acme Ltd" } });
    expect(writes(calls)).toEqual([]);
  });

  it("refuses free email providers and things that are not domains", async () => {
    const { calls } = mockFetch(F.routes());
    expect(
      error(await server.call("attio_find_or_create_company", { domain: "bo@gmail.com" })).code,
    ).toBe("BAD_INPUT");
    expect(
      error(await server.call("attio_find_or_create_company", { domain: "not a domain" })).code,
    ).toBe("BAD_INPUT");
    expect(calls).toEqual([]);
  });
});
