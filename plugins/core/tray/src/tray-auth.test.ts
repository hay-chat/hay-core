import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ensureTokens,
  exchangeCode,
  fetchStoreInfo,
  isTrayHosted,
  normalizeApiAddress,
  refreshTokens,
  startTokenKeeper,
  tokenFingerprint,
  TrayAuthError,
  trayDateToIso,
  type TrayState,
  type TrayTokens,
} from "./tray-auth.js";

const API = "https://loja.commercesuite.com.br/web_api";
const NOW = Date.parse("2026-12-07T12:00:00Z");

const CREATED = {
  message: "Created tokens",
  code: "200",
  access_token: "access-1",
  refresh_token: "refresh-1",
  date_expiration_access_token: "2026-12-07 12:00:00", // 15:00Z
  date_expiration_refresh_token: "2027-01-06 09:00:00",
  api_host: API,
  store_id: "391250",
};

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function memoryState(initial?: TrayTokens): TrayState & { saved: Map<string, unknown> } {
  const saved = new Map<string, unknown>(initial ? [["tokens", initial]] : []);
  return {
    saved,
    get: async <T>(key: string) => (saved.get(key) as T) ?? null,
    set: async (key: string, value: unknown) => {
      saved.set(key, value);
    },
    delete: async (key: string) => {
      saved.delete(key);
    },
  };
}

const logger = { info: () => {} };
const input = { apiAddress: API, code: "code-1", consumerKey: "ck", consumerSecret: "cs", logger };

function stored(overrides: Partial<TrayTokens> = {}): TrayTokens {
  return {
    apiAddress: API,
    accessToken: "access-0",
    refreshToken: "refresh-0",
    accessExpiresAt: "2026-12-07T15:00:00.000Z",
    refreshExpiresAt: "2027-01-06T12:00:00.000Z",
    storeId: "391250",
    fingerprint: tokenFingerprint(API, "code-1"),
    ...overrides,
  };
}

afterEach(() => vi.unstubAllGlobals());

describe("normalizeApiAddress", () => {
  it("turns a store address into its /web_api root", () => {
    expect(normalizeApiAddress("www.Loja.com.br")).toBe("https://www.loja.com.br/web_api");
    expect(normalizeApiAddress("https://www.loja.com.br/")).toBe("https://www.loja.com.br/web_api");
    expect(normalizeApiAddress(" https://loja.commercesuite.com.br/web_api/ ")).toBe(
      "https://loja.commercesuite.com.br/web_api",
    );
  });

  it("refuses plain http, credentials and non-hosts", () => {
    expect(normalizeApiAddress("http://www.loja.com.br")).toBeNull();
    expect(normalizeApiAddress("https://user:pw@loja.com.br")).toBeNull();
    expect(normalizeApiAddress("localhost")).toBeNull();
    expect(normalizeApiAddress("")).toBeNull();
  });
});

describe("isTrayHosted", () => {
  it("accepts only https hosts Tray runs", () => {
    expect(isTrayHosted("https://loja.commercesuite.com.br/web_api")).toBe(true);
    expect(isTrayHosted("https://www.loja.com.br/web_api")).toBe(false);
    expect(isTrayHosted("https://commercesuite.com.br.evil.test/web_api")).toBe(false);
    expect(isTrayHosted("https://evilcommercesuite.com.br/web_api")).toBe(false);
    expect(isTrayHosted("https://loja.commercesuite.com.br:8443/web_api")).toBe(false);
    expect(isTrayHosted("http://loja.commercesuite.com.br/web_api")).toBe(false);
  });
});

describe("trayDateToIso", () => {
  it("reads Tray dates as Brasília time", () => {
    expect(trayDateToIso("2026-12-07 14:58:21")).toBe("2026-12-07T17:58:21.000Z");
    expect(trayDateToIso("0000-00-00 00:00:00")).toBeNull();
  });
});

describe("exchangeCode", () => {
  it("does not follow a redirect from the auth endpoint", async () => {
    const fetchMock = vi.fn(
      async (_url: string, _init?: RequestInit) =>
        new Response(null, { status: 307, headers: { location: "https://other.example/auth" } }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(exchangeCode(API, "ck", "cs", "code-1")).rejects.toBeInstanceOf(TrayAuthError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[1]?.redirect).toBe("manual");
  });

  it("does not follow a redirect when renewing tokens", async () => {
    const fetchMock = vi.fn(
      async (_url: string, _init?: RequestInit) =>
        new Response(null, { status: 302, headers: { location: "https://other.example/auth" } }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(refreshTokens(stored())).rejects.toBeInstanceOf(TrayAuthError);
    expect(fetchMock.mock.calls[0]?.[1]?.redirect).toBe("manual");
  });

  it("never sends the partner secret to a host Tray does not run", async () => {
    const fetchMock = vi.fn(async () => jsonResponse(200, CREATED));
    vi.stubGlobal("fetch", fetchMock);
    await expect(
      exchangeCode("https://www.merchant-domain.com.br/web_api", "ck", "cs", "c"),
    ).rejects.toThrow(/commercesuite/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("posts consumer_key, consumer_secret and code form-encoded to {api}/auth", async () => {
    const fetchMock = vi.fn(async () => jsonResponse(200, CREATED));
    vi.stubGlobal("fetch", fetchMock);
    const tokens = await exchangeCode(API, "ck", "cs", " code-1 ");
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`${API}/auth`);
    expect(init.method).toBe("POST");
    expect(Object.fromEntries(new URLSearchParams(String(init.body)))).toEqual({
      consumer_key: "ck",
      consumer_secret: "cs",
      code: "code-1",
    });
    expect(tokens).toMatchObject({
      accessToken: "access-1",
      refreshToken: "refresh-1",
      accessExpiresAt: "2026-12-07T15:00:00.000Z",
      storeId: "391250",
      fingerprint: tokenFingerprint(API, "code-1"),
    });
  });

  it("explains Tray's own error codes", async () => {
    vi.stubGlobal("fetch", async () => jsonResponse(401, { code: 1001, message: "Error" }));
    await expect(exchangeCode(API, "ck", "cs", "c")).rejects.toThrow(/store is blocked/);
  });

  it("tells the merchant to copy the code again on a plain refusal", async () => {
    vi.stubGlobal("fetch", async () => jsonResponse(400, { message: "Invalid code" }));
    await expect(exchangeCode(API, "ck", "cs", "c")).rejects.toThrow(/Meus aplicativos/);
  });

  it("points at the address when the API is not there", async () => {
    vi.stubGlobal("fetch", async () => jsonResponse(404, {}));
    await expect(exchangeCode(API, "ck", "cs", "c")).rejects.toBeInstanceOf(TrayAuthError);
    await expect(exchangeCode(API, "ck", "cs", "c")).rejects.toThrow(/address/);
  });
});

describe("ensureTokens", () => {
  it("exchanges the code on first connect and saves the tokens", async () => {
    vi.stubGlobal("fetch", async () => jsonResponse(200, CREATED));
    const state = memoryState();
    const tokens = await ensureTokens({ ...input, state, now: NOW });
    expect(tokens.accessToken).toBe("access-1");
    expect(state.saved.get("tokens")).toEqual(tokens);
  });

  it("reuses a valid stored token without calling Tray", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const tokens = await ensureTokens({ ...input, state: memoryState(stored()), now: NOW });
    expect(tokens.accessToken).toBe("access-0");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refreshes an expired access token with GET {api}/auth?refresh_token=", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse(200, { ...CREATED, message: "Refreshed tokens", access_token: "access-2" }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const state = memoryState(stored({ accessExpiresAt: "2026-12-07T11:00:00.000Z" }));
    const tokens = await ensureTokens({ ...input, state, now: NOW });
    const url = new URL(String((fetchMock.mock.calls[0] as unknown[])[0]));
    expect(url.pathname).toBe("/web_api/auth");
    expect(url.searchParams.get("refresh_token")).toBe("refresh-0");
    expect(tokens.accessToken).toBe("access-2");
    expect((state.saved.get("tokens") as TrayTokens).accessToken).toBe("access-2");
  });

  it("saves a rotated refresh token so the next renewal uses it", async () => {
    vi.stubGlobal("fetch", async () =>
      jsonResponse(200, { ...CREATED, access_token: "access-2", refresh_token: "refresh-2" }),
    );
    const state = memoryState(stored({ accessExpiresAt: "2026-12-07T11:00:00.000Z" }));
    await ensureTokens({ ...input, state, now: NOW });
    expect((state.saved.get("tokens") as TrayTokens).refreshToken).toBe("refresh-2");
  });

  it("falls back to the code when the refresh is refused", async () => {
    const fetchMock = vi.fn(async (url: string | URL) =>
      String(url).includes("refresh_token")
        ? jsonResponse(401, { code: 1000 })
        : jsonResponse(200, CREATED),
    );
    vi.stubGlobal("fetch", fetchMock);
    const state = memoryState(stored({ accessExpiresAt: "2026-12-07T11:00:00.000Z" }));
    const tokens = await ensureTokens({ ...input, state, now: NOW });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(tokens.accessToken).toBe("access-1");
  });

  it("exchanges again when the merchant pastes a new code", async () => {
    vi.stubGlobal("fetch", async () => jsonResponse(200, CREATED));
    const state = memoryState(stored());
    const tokens = await ensureTokens({ ...input, code: "code-2", state, now: NOW });
    expect(tokens.fingerprint).toBe(tokenFingerprint(API, "code-2"));
  });

  it("works without state (tokens are not kept)", async () => {
    vi.stubGlobal("fetch", async () => jsonResponse(200, CREATED));
    const tokens = await ensureTokens({ ...input, state: undefined, now: NOW });
    expect(tokens.accessToken).toBe("access-1");
  });
});

describe("fetchStoreInfo", () => {
  it("reads the store with the access token", async () => {
    const fetchMock = vi.fn(async () => jsonResponse(200, { id: "391250", name: "Loja Teste" }));
    vi.stubGlobal("fetch", fetchMock);
    const info = await fetchStoreInfo(stored());
    const url = new URL(String((fetchMock.mock.calls[0] as unknown[])[0]));
    expect(url.pathname).toBe("/web_api/info");
    expect(url.searchParams.get("access_token")).toBe("access-0");
    expect(info).toEqual({ id: "391250", name: "Loja Teste" });
  });
});

describe("startTokenKeeper", () => {
  it("renews in the background and serves the newest tokens", async () => {
    vi.useFakeTimers();
    try {
      const renew = vi.fn(async () => stored({ accessToken: "access-9" }));
      const errors: unknown[] = [];
      const keeper = startTokenKeeper(stored(), renew, {
        intervalMs: 1000,
        onError: (e) => errors.push(e),
      });
      expect(keeper.current().accessToken).toBe("access-0");
      await vi.advanceTimersByTimeAsync(1000);
      expect(renew).toHaveBeenCalledTimes(1);
      expect(keeper.current().accessToken).toBe("access-9");
      keeper.stop();
      await vi.advanceTimersByTimeAsync(5000);
      expect(renew).toHaveBeenCalledTimes(1);
      expect(errors).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the last tokens and reports when a renewal fails", async () => {
    vi.useFakeTimers();
    try {
      const errors: unknown[] = [];
      const keeper = startTokenKeeper(stored(), async () => Promise.reject(new Error("down")), {
        intervalMs: 1000,
        onError: (e) => errors.push(e),
      });
      await vi.advanceTimersByTimeAsync(1000);
      expect(keeper.current().accessToken).toBe("access-0");
      expect(errors).toHaveLength(1);
      keeper.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});
