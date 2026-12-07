import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ensureToken,
  forgetToken,
  GuestyAuthError,
  RENEW_MARGIN_MS,
  TOKEN_URL,
  tokenFingerprint,
  type GuestyState,
  type GuestyToken,
} from "./guesty-auth.js";

function memoryState(): GuestyState & { data: Map<string, unknown> } {
  const data = new Map<string, unknown>();
  return {
    data,
    get: async <T>(key: string) => (data.has(key) ? (data.get(key) as T) : null),
    set: async (key: string, value: unknown) => {
      data.set(key, value);
    },
    delete: async (key: string) => {
      data.delete(key);
    },
  };
}

const logger = { info: () => {} };
const NOW = Date.parse("2026-12-07T12:00:00Z");

function stubTokenEndpoint(responses: Array<{ status: number; body: unknown }>) {
  const calls: Array<{ url: string; form: Record<string, string> }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: { body: string }) => {
      calls.push({ url, form: Object.fromEntries(new URLSearchParams(init.body)) });
      const next = responses.shift() ?? { status: 500, body: {} };
      return new Response(JSON.stringify(next.body), { status: next.status });
    }),
  );
  return calls;
}

const issued = (token: string) => ({
  status: 200,
  body: { token_type: "Bearer", expires_in: 86400, access_token: token, scope: "open-api" },
});

afterEach(() => vi.unstubAllGlobals());

describe("ensureToken", () => {
  it("exchanges the client credentials once and keeps the token in state", async () => {
    const state = memoryState();
    const calls = stubTokenEndpoint([issued("tok-1")]);
    const input = { state, clientId: "id", clientSecret: "secret", logger, now: NOW };

    const first = await ensureToken(input);
    const second = await ensureToken({ ...input, now: NOW + 10 * 3600 * 1000 });

    expect(first.accessToken).toBe("tok-1");
    expect(first.expiresAt).toBe("2026-12-08T12:00:00.000Z");
    expect(second).toEqual(first);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(TOKEN_URL);
    expect(calls[0].form).toEqual({
      grant_type: "client_credentials",
      scope: "open-api",
      client_id: "id",
      client_secret: "secret",
    });
  });

  it("renews within an hour of expiry", async () => {
    const state = memoryState();
    stubTokenEndpoint([issued("tok-1"), issued("tok-2")]);
    const input = { state, clientId: "id", clientSecret: "secret", logger, now: NOW };
    await ensureToken(input);
    const later = await ensureToken({ ...input, now: NOW + 86400 * 1000 - RENEW_MARGIN_MS + 1 });
    expect(later.accessToken).toBe("tok-2");
  });

  it("does not reuse a token issued for other credentials", async () => {
    const state = memoryState();
    stubTokenEndpoint([issued("tok-new")]);
    const old: GuestyToken = {
      accessToken: "tok-old",
      expiresAt: new Date(NOW + 20 * 3600 * 1000).toISOString(),
      fingerprint: tokenFingerprint("id", "old-secret"),
    };
    state.data.set("token", old);
    const token = await ensureToken({ state, clientId: "id", clientSecret: "secret", logger, now: NOW });
    expect(token.accessToken).toBe("tok-new");
  });

  it("shares one token request between concurrent callers", async () => {
    const state = memoryState();
    const calls = stubTokenEndpoint([issued("tok-1"), issued("tok-2")]);
    const input = { state, clientId: "id", clientSecret: "secret", logger, now: NOW };
    const [a, b] = await Promise.all([ensureToken(input), ensureToken(input)]);
    expect(a.accessToken).toBe("tok-1");
    expect(b.accessToken).toBe("tok-1");
    expect(calls).toHaveLength(1);
  });

  it("explains an exhausted daily token quota", async () => {
    stubTokenEndpoint([{ status: 429, body: {} }]);
    const err = await ensureToken({ state: memoryState(), clientId: "id", clientSecret: "s", logger, now: NOW }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(GuestyAuthError);
    expect((err as Error).message).toContain("five per day");
  });

  it("explains rejected credentials and stores nothing", async () => {
    const state = memoryState();
    stubTokenEndpoint([{ status: 401, body: { error: "invalid_client" } }]);
    await expect(ensureToken({ state, clientId: "id", clientSecret: "bad", logger, now: NOW })).rejects.toThrow(
      /rejected the client ID or client secret/,
    );
    expect(state.data.size).toBe(0);
  });

  it("forgets the stored token", async () => {
    const state = memoryState();
    state.data.set("token", { accessToken: "x" });
    await forgetToken(state);
    expect(state.data.size).toBe(0);
  });
});
