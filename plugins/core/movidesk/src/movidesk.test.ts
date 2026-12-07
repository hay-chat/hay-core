import { describe, expect, it, vi } from "vitest";
import { redact, resolveAgent } from "./movidesk";

const creds = { token: "secret-token-123", agentEmail: "hay@acme.com" };

function stub(status: number, body: unknown) {
  const fetchImpl = vi.fn(
    async (_url: string | URL | Request, _init?: RequestInit) =>
      new Response(typeof body === "string" ? body : JSON.stringify(body), { status }),
  );
  return fetchImpl as unknown as typeof fetch & typeof fetchImpl;
}

describe("resolveAgent", () => {
  it("returns the agent's person id after a real round-trip", async () => {
    const fetchImpl = stub(200, [
      { id: "c-1", profileType: 2 },
      { id: "agent-9", profileType: 3 },
    ]);
    expect(await resolveAgent(creds, fetchImpl)).toEqual({ agentId: "agent-9" });
    const url = new URL(String(fetchImpl.mock.calls[0][0]));
    expect(url.pathname).toBe("/public/v1/persons");
    expect(url.searchParams.get("token")).toBe(creds.token);
    expect(url.searchParams.get("$filter")).toBe("Emails/any(e: e/email eq 'hay@acme.com')");
  });

  it("explains a missing agent", async () => {
    const result = await resolveAgent(creds, stub(200, [{ id: "c-1", profileType: 2 }]));
    expect("problem" in result && result.problem).toMatch(/No Movidesk agent/);
  });

  it("explains a rejected key", async () => {
    const result = await resolveAgent(creds, stub(401, ""));
    expect("problem" in result && result.problem).toMatch(/rejected the API key/);
  });

  it("explains rate limiting", async () => {
    const result = await resolveAgent(creds, stub(429, ""));
    expect("problem" in result && result.problem).toMatch(/rate limiting/);
  });

  it("never puts the key in a message", async () => {
    const result = await resolveAgent(creds, stub(500, `boom ?token=${creds.token}`));
    expect(JSON.stringify(result)).not.toContain(creds.token);
    const failing = vi.fn(async () => {
      throw new TypeError(`fetch failed ?token=${creds.token}`);
    }) as unknown as typeof fetch;
    expect(JSON.stringify(await resolveAgent(creds, failing))).not.toContain(creds.token);
  });
});

describe("redact", () => {
  it("removes the key and any token query value", () => {
    expect(redact("a k1 b token=zzz&c", "k1")).toBe("a [redacted] b token=[redacted]&c");
  });
});
