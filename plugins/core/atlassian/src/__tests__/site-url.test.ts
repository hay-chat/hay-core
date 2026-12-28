/**
 * The Confluence router runs inside the Hay.chat server, so it may only talk to
 * Atlassian Cloud hosts, and its errors must not repeat what a host answered.
 */
import { describe, it, expect, vi } from "vitest";
import { ConfluenceClient } from "../confluence-client.js";

// The server modules the router imports; only the pure host parser is real.
vi.mock("@server/trpc", () => {
  const procedure = { input: () => ({ query: (fn: unknown) => fn }) };
  return { pluginRouterProcedure: procedure, router: (def: unknown) => def };
});
vi.mock("@server/repositories/plugin-instance.repository", () => ({
  pluginInstanceRepository: {},
}));
vi.mock("@server/lib/auth/utils/encryption", () => ({ decryptConfig: (c: unknown) => c }));
vi.mock("@server/lib/logger", () => ({
  createLogger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
}));
vi.mock("@server/utils/ssrf", () => ({ ssrfPinnedFetch: vi.fn() }));
vi.mock(
  "@server/plugin-host/egress-policy",
  () => import("../../../../../server/plugin-host/egress-policy"),
);

const { atlassianSiteOrigin, toTrpcError } = await import("../router.js");

describe("Confluence site URL", () => {
  it.each([
    "http://127.0.0.1:1/?x=",
    "http://169.254.169.254/",
    "https://evil.example/",
    "https://team.atlassian.net.evil.example",
    "https://team.atlassian.net:8443",
    "http://team.atlassian.net",
  ])("refuses %s", (raw) => {
    expect(atlassianSiteOrigin(raw)).toBeNull();
  });

  it.each(["https://team.atlassian.net/", "team", "team.atlassian.net/wiki"])(
    "normalises %s to the site origin",
    (raw) => {
      expect(atlassianSiteOrigin(raw)).toBe("https://team.atlassian.net");
    },
  );
});

describe("Confluence errors", () => {
  it.each([
    [401, "Confluence rejected the credentials"],
    [404, "Confluence request failed"],
  ])("sends a fixed message for a %i, through the given fetch", async (status, message) => {
    const fetchImpl = vi.fn(async () => new Response("secret", { status }));
    const client = new ConfluenceClient(
      { mode: "basic", email: "a@x.com", apiToken: "t", siteUrl: "https://team.atlassian.net" },
      fetchImpl as unknown as typeof fetch,
    );
    const error = await client.listSpaces().catch((err: unknown) => err);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(toTrpcError(error).message).toBe(message);
  });
});
