import { describe, expect, it, vi } from "vitest";
import { checkCredentials, normalizeSubdomain } from "./freshdesk";

describe("normalizeSubdomain", () => {
  it.each([
    ["acme", "acme"],
    [" ACME ", "acme"],
    ["acme.freshdesk.com", "acme"],
    ["https://acme-support.freshdesk.com/a/tickets/1", "acme-support"],
  ])("%s → %s", (input, expected) => {
    expect(normalizeSubdomain(input)).toBe(expected);
  });

  it.each(["", "support.acme.com", "acme_x", "-acme"])("rejects %j", (input) => {
    expect(normalizeSubdomain(input)).toBeNull();
  });
});

describe("checkCredentials", () => {
  const creds = { subdomain: "acme", apiKey: "key" };
  const answer = (status: number) =>
    vi.fn(async () => new Response(JSON.stringify({ id: 1 }), { status }));

  it("accepts a key Freshdesk answers for", async () => {
    const fetchImpl = answer(200);
    expect(await checkCredentials(creds, fetchImpl as unknown as typeof fetch)).toBeNull();
    expect(String(fetchImpl.mock.calls[0])).toContain(
      "https://acme.freshdesk.com/api/v2/agents/me",
    );
  });

  it.each([
    [401, /rejected the API key/],
    [403, /refused access/],
    [404, /Check the subdomain/],
    [429, /status 429/],
  ])("explains HTTP %i", async (status, message) => {
    expect(await checkCredentials(creds, answer(status) as unknown as typeof fetch)).toMatch(
      message,
    );
  });

  it("explains a network failure", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error("getaddrinfo ENOTFOUND");
    });
    expect(await checkCredentials(creds, fetchImpl as unknown as typeof fetch)).toMatch(
      /Could not reach acme.freshdesk.com/,
    );
  });
});
