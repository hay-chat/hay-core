/**
 * Customers run different Twenty versions: 2.x renamed the note/task link
 * fields and stores bare company domains. Both must keep working.
 */
import { createRequire } from "node:module";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

process.env.TWENTY_URL = "https://crm.example.com";
process.env.TWENTY_API_KEY = "test-key";
const require = createRequire(import.meta.url);
const { createLink, listLinks, domainLookupValues } = require("../lib/links");

const reply = (status, body) => new Response(JSON.stringify(body), { status });
const calls = () => fetch.mock.calls.map(([url, init]) => ({ url: String(url), body: init.body }));

/** Twenty 1.x rejects the new names; message copied from a real v1.12. */
const twenty1x = async (url, init) => {
  const field = `${url}${init.body ?? ""}`.match(/target(Company|Person)Id/)?.[0];
  return field
    ? reply(400, { messages: [`Field metadata not found for field: ${field}`] })
    : reply(200, { data: { noteTargets: [{ id: "nt-1", noteId: "n-1" }] } });
};

beforeEach(() => vi.stubGlobal("fetch", vi.fn()));
afterEach(() => vi.unstubAllGlobals());

describe("note/task links", () => {
  it("uses the 2.x field names", async () => {
    fetch.mockImplementation(async () => reply(201, { data: {} }));
    await createLink("taskTargets", { taskId: "t-1" }, "person", "p-1");
    expect(calls().map((c) => JSON.parse(c.body))).toEqual([
      { taskId: "t-1", targetPersonId: "p-1" },
    ]);
  });

  it("falls back to the 1.x field names", async () => {
    fetch.mockImplementation(twenty1x);
    await createLink("noteTargets", { noteId: "n-1" }, "company", "co-1");
    expect(JSON.parse(calls().at(-1).body)).toEqual({ noteId: "n-1", companyId: "co-1" });
    expect(await listLinks("noteTargets", "company", "co-1", 50)).toHaveLength(1);
  });

  it("surfaces unrelated 400s without retrying", async () => {
    fetch.mockImplementation(async () => reply(400, { messages: ["invalid UUID"] }));
    await expect(createLink("noteTargets", { noteId: "x" }, "company", "co-1")).rejects.toThrow(
      "invalid UUID",
    );
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

it("looks a domain up as given, as a bare host and as a URL", () => {
  expect(domainLookupValues("https://www.Example.com/about")).toEqual([
    "https://www.Example.com/about",
    "example.com",
    "https://example.com",
    "https://www.example.com",
  ]);
});
