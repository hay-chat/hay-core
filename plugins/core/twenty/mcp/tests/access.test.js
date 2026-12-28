/**
 * Who may read or change what, and what may go into a request path. Boots the
 * real server (stdio swapped for an in-memory transport) so calls go through
 * argument validation and carry the caller identity in `_meta`, as core's do.
 */
import { createRequire } from "node:module";
import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";

const require = createRequire(import.meta.url);
const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = require("@modelcontextprotocol/sdk/inMemory.js");
const { CUSTOMER_META_KEY } = require("@hay/plugin-sdk/identity");

const caller = (identity) => ({ [CUSTOMER_META_KEY]: identity });
const STAFF = caller({ trust: "staff" });
const ANONYMOUS = caller({ trust: "none" });
const ANA = caller({ trust: "verified", source: "test", email: "ana@example.com" });

const PERSON = {
  id: "p1",
  name: { firstName: "Ana", lastName: "Souza" },
  emails: { primaryEmail: "ana@example.com", additionalEmails: [] },
  phones: { primaryPhoneNumber: "" },
};
const OTHER = { ...PERSON, id: "p2", emails: { primaryEmail: "bo@example.com" } };

let client;
let calls;

const call = async (name, args, meta) => {
  try {
    const res = await client.callTool({ name, arguments: args, _meta: meta });
    return { isError: Boolean(res.isError), text: res.content[0].text };
  } catch (err) {
    return { isError: true, text: err.message };
  }
};
const writes = () => calls.filter((c) => c.method !== "GET");

beforeAll(async () => {
  process.env.TWENTY_URL = "https://crm.example.com";
  process.env.TWENTY_API_KEY = "test-key";
  const connect = McpServer.prototype.connect;
  let booted;
  McpServer.prototype.connect = async function () {
    booted = this;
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
  vi.stubGlobal("fetch", async (input, init = {}) => {
    const url = new URL(String(input));
    const method = init.method || "GET";
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method, url, path: url.pathname, body });
    const person = url.pathname.endsWith("/p2") ? OTHER : PERSON;
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      text: async () => JSON.stringify({ data: { person, people: [PERSON], id: "new-1" } }),
    };
  });
});

const STAFF_ONLY = [
  ["search_people", {}],
  ["list_people_by_company", { companyId: "c1" }],
  ["find_company_by_domain", { domain: "example.com" }],
  ["find_company_by_name", { name: "Acme" }],
  ["get_company", { companyId: "c1" }],
  ["search_companies", { query: "a" }],
  ["list_companies", {}],
  ["update_company", { companyId: "c1", name: "x" }],
  ["list_notes_by_person", { personId: "p1" }],
  ["list_notes_by_company", { companyId: "c1" }],
  ["find_tasks", {}],
  ["update_task", { taskId: "t1", status: "DONE" }],
  ["list_objects", {}],
  ["get_select_options", { objectName: "company", fieldName: "stage" }],
  ["list_records", { objectNamePlural: "people" }],
  ["get_record", { objectNamePlural: "people", recordId: "p1" }],
];

describe("staff-only tools", () => {
  it.each(STAFF_ONLY)("%s is refused for a customer conversation", async (name, args) => {
    for (const meta of [ANA, ANONYMOUS, undefined]) {
      const res = await call(name, args, meta);
      expect(res.isError).toBe(true);
    }
    expect(calls).toEqual([]);
  });

  it("run for staff", async () => {
    expect((await call("search_people", {}, STAFF)).isError).toBe(false);
    expect(
      (await call("get_record", { objectNamePlural: "people", recordId: "p1" }, STAFF)).isError,
    ).toBe(false);
  });
});

describe("a customer's own person record", () => {
  it("is found only by the verified customer's own email", async () => {
    expect((await call("find_person_by_email", { email: "bo@example.com" }, ANA)).isError).toBe(
      true,
    );
    expect(
      (await call("find_person_by_email", { email: "ana@example.com" }, ANONYMOUS)).isError,
    ).toBe(true);
    expect(calls).toEqual([]);

    expect((await call("find_person_by_email", { email: "ANA@example.com" }, ANA)).isError).toBe(
      false,
    );
    expect(calls[0].url.searchParams.get("filter")).toBe("emails.primaryEmail[eq]:ana@example.com");
    expect(calls[0].url.searchParams.get("depth")).toBe("0");
  });

  it("is the only one get_person returns, without related records", async () => {
    const other = await call("get_person", { personId: "p2" }, ANA);
    expect(other.isError).toBe(true);
    expect(other.text).not.toContain("bo@example.com");

    const own = await call("get_person", { personId: "p1" }, ANA);
    expect(own.isError).toBe(false);
    expect(calls.at(-1).url.searchParams.get("depth")).toBe("0");

    calls = [];
    expect((await call("get_person", { personId: "p1" }, ANONYMOUS)).isError).toBe(true);
    expect(calls).toEqual([]);
    expect((await call("get_person", { personId: "p2" }, STAFF)).isError).toBe(false);
  });

  it("is the only one update_person changes", async () => {
    expect((await call("update_person", { personId: "p1", city: "x" }, ANONYMOUS)).isError).toBe(
      true,
    );
    expect(calls).toEqual([]);
    expect((await call("update_person", { personId: "p2", city: "x" }, ANA)).isError).toBe(true);
    expect(writes()).toEqual([]);

    expect((await call("update_person", { personId: "p1", city: "x" }, ANA)).isError).toBe(false);
    expect((await call("update_person", { personId: "p2", city: "x" }, STAFF)).isError).toBe(false);
    expect(writes().map((c) => c.path)).toEqual(["/rest/people/p1", "/rest/people/p2"]);
  });
});

describe("records created from a customer conversation", () => {
  const links = { personId: "p1", companyId: "c1" };
  const targets = () => writes().filter((c) => c.path.endsWith("Targets"));

  it("labels note and task text as unverified", async () => {
    await call("create_note", { title: "Hi", body: "text", ...links }, ANA);
    await call("create_task", { title: "Do", body: "text" }, ANONYMOUS);
    const [note, task] = writes().filter((c) => !c.path.endsWith("Targets"));
    for (const { body } of [note, task]) {
      expect(body.title).toMatch(/^\[Unverified/);
      expect(body.bodyV2.markdown).toMatch(/^\[Unverified chat input[^\n]*\n\ntext$/);
    }
  });

  it("links nothing for an anonymous sender", async () => {
    await call("create_note", { title: "Hi", body: "text", ...links }, ANONYMOUS);
    await call("create_task", { title: "Do", ...links }, ANONYMOUS);
    await call("create_person", { firstName: "A", companyId: "c1" }, ANONYMOUS);
    expect(targets()).toEqual([]);
    expect(writes().at(-1).body.companyId).toBeUndefined();
  });

  it("keeps links and text as given for staff", async () => {
    await call("create_note", { title: "Hi", body: "text", ...links }, STAFF);
    expect(writes()[0].body.title).toBe("Hi");
    expect(writes()[0].body.bodyV2.markdown).toBe("text");
    expect(targets()).toHaveLength(2);
  });
});

describe("request paths", () => {
  it.each(["list_records", "get_record", "create_record", "update_record", "delete_record"])(
    "%s accepts only a plain object name",
    async (name) => {
      const args = { objectNamePlural: "../x", recordId: "r1", data: {} };
      expect((await call(name, args, STAFF)).isError).toBe(true);
      expect(calls).toEqual([]);
    },
  );

  it("keeps a record id inside its own path segment", async () => {
    await call("get_record", { objectNamePlural: "people", recordId: "a/../../x?y#z" }, STAFF);
    expect(calls[0].path).toBe("/rest/people/a%2F..%2F..%2Fx%3Fy%23z");
    calls = [];
    for (const recordId of ["..", ".", ""]) {
      const res = await call("get_record", { objectNamePlural: "people", recordId }, STAFF);
      expect(res.isError).toBe(true);
    }
    expect(calls).toEqual([]);
  });

  it("applies the same rule to the typed tools", async () => {
    await call("get_company", { companyId: "a/b" }, STAFF);
    await call("update_task", { taskId: "a/b", status: "DONE" }, STAFF);
    expect(calls.map((c) => c.path)).toEqual(["/rest/companies/a%2Fb", "/rest/tasks/a%2Fb"]);
  });
});
