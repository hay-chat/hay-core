import { TRPCError } from "@trpc/server";

const findByPluginId = jest.fn();
const findByOrgAndPlugin = jest.fn();
const clearAuthState = jest.fn();
const updateAuthState = jest.fn();
const upsertInstance = jest.fn();
const clearForInstance = jest.fn();
const claimRoutes = jest.fn();
const stopPluginWorker = jest.fn();
const startPluginWorker = jest.fn();
const retrieveState = jest.fn();
const storeState = jest.fn();
const resolveConfigWithEnv = jest.fn();

// Provider token endpoints are reached through the SSRF-safe fetch; here it
// forwards to the faked global fetch, recording the options it was given.
const mockSafeFetchInits: Array<RequestInit & { timeoutMs: number }> = [];
jest.mock("@server/utils/ssrf", () => ({
  safeFetch: (url: string, init: RequestInit & { timeoutMs: number }) => {
    mockSafeFetchInits.push(init);
    const { timeoutMs: _timeoutMs, ...rest } = init;
    return global.fetch(url, rest);
  },
}));
jest.mock("@server/repositories/plugin-registry.repository", () => ({
  pluginRegistryRepository: { findByPluginId },
}));
jest.mock("@server/repositories/plugin-instance.repository", () => ({
  pluginInstanceRepository: { findByOrgAndPlugin, clearAuthState, updateAuthState, upsertInstance },
}));
jest.mock("@server/repositories/plugin-webhook-route.repository", () => ({
  pluginWebhookRouteRepository: {
    clearForInstance,
    claimRoutes,
    findByKey: jest.fn().mockResolvedValue(null),
    countForInstance: jest.fn().mockResolvedValue(0),
  },
}));
jest.mock("@server/services/plugin-manager.service", () => ({
  pluginManagerService: { stopPluginWorker, startPluginWorker },
}));
jest.mock("@server/services/oauth-state.service", () => ({
  oauthStateService: {
    retrieveState,
    storeState,
    generateNonce: () => "nonce-123",
    generatePKCE: () => ({ codeVerifier: "verifier", codeChallenge: "challenge" }),
  },
}));
jest.mock("@server/lib/config-resolver", () => ({
  resolveConfigWithEnv,
  resolveConfigForWorker: (config: Record<string, unknown> | undefined) => config ?? {},
}));

import {
  oauthService,
  substituteUrlPlaceholders,
  tokenResponseExtras,
} from "../../services/oauth.service";

const TOKEN_URL = "https://graph.facebook.com/v21.0/oauth/access_token";

function registryPlugin(oauth2Extra: Record<string, unknown> = {}) {
  return {
    id: "reg-1",
    pluginId: "p",
    metadata: {
      configSchema: {},
      authMethods: [
        {
          id: "p-oauth",
          type: "oauth2",
          label: "Connect",
          authorizationUrl: "https://example.com/authorize",
          tokenUrl: TOKEN_URL,
          clientId: "clientId",
          clientSecret: "clientSecret",
          scopes: ["s1"],
          ...oauth2Extra,
        },
      ],
    },
  };
}

function jsonResponse(body: unknown, ok = true, status = 200) {
  return {
    ok,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

function instance(overrides: Record<string, unknown> = {}) {
  return {
    id: "inst-1",
    organizationId: "org-1",
    config: {},
    authState: { methodId: "p-oauth", credentials: { accessToken: "stored-token" } },
    ...overrides,
  };
}

const fetchMock = jest.fn();

beforeEach(() => {
  jest.resetAllMocks();
  global.fetch = fetchMock as unknown as typeof fetch;
  resolveConfigWithEnv.mockReturnValue({
    values: {},
    metadata: { clientId: { value: "app-id" }, clientSecret: { value: "app-secret" } },
  });
  findByPluginId.mockResolvedValue(registryPlugin());
  findByOrgAndPlugin.mockResolvedValue(instance());
  updateAuthState.mockResolvedValue(undefined);
  upsertInstance.mockResolvedValue(undefined);
  clearForInstance.mockResolvedValue(undefined);
  claimRoutes.mockResolvedValue({ conflicts: [], previousOwners: [] });
  startPluginWorker.mockResolvedValue({ port: 4321 });
});

describe("oauthService.completeWithCode", () => {
  it("exchanges the code via GET without redirect_uri and runs onConnected with extras", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ access_token: "biz-token", token_type: "bearer" }))
      .mockResolvedValueOnce(jsonResponse({ routingKeys: ["WABA1", "PN1"] }));

    const result = await oauthService.completeWithCode("org-1", "p", "the-code", {
      waba_id: "WABA1",
      phone_number_id: "PN1",
    });

    // 1st call: the code exchange
    const [exchangeUrl, exchangeInit] = fetchMock.mock.calls[0];
    const url = new URL(exchangeUrl as string);
    expect(exchangeInit).toEqual({ method: "GET" });
    expect(mockSafeFetchInits[mockSafeFetchInits.length - 1]).toMatchObject({
      timeoutMs: expect.any(Number),
    });
    expect(url.origin + url.pathname).toBe(TOKEN_URL);
    expect(url.searchParams.get("client_id")).toBe("app-id");
    expect(url.searchParams.get("client_secret")).toBe("app-secret");
    expect(url.searchParams.get("code")).toBe("the-code");
    expect(url.searchParams.has("redirect_uri")).toBe(false);
    expect(url.searchParams.has("grant_type")).toBe(false);

    // Tokens stored on the existing instance
    expect(updateAuthState).toHaveBeenCalledWith(
      "inst-1",
      "org-1",
      expect.objectContaining({
        methodId: "p-oauth",
        credentials: expect.objectContaining({
          accessToken: "biz-token",
          tokenType: "bearer",
          expiresAt: undefined,
        }),
      }),
    );
    expect(upsertInstance).not.toHaveBeenCalled();

    // 2nd call: the worker hook with extras
    const [hookUrl, hookInit] = fetchMock.mock.calls[1];
    expect(hookUrl).toBe("http://127.0.0.1:4321/on-connected");
    const body = JSON.parse((hookInit as { body: string }).body);
    expect(body.extras).toEqual({ waba_id: "WABA1", phone_number_id: "PN1" });
    // The worker pulls the connected account's credentials; core does not push them.
    expect(body).not.toHaveProperty("authState");

    expect(claimRoutes).toHaveBeenCalledWith("p", "org-1", "inst-1", ["WABA1", "PN1"], {
      allowTransfer: false,
    });
    expect(result).toEqual({ success: true, onConnected: { ok: true, routingKeyCount: 2 } });
  });

  it("stops a running worker before running onConnected, so the next start sees the new account", async () => {
    stopPluginWorker.mockResolvedValue(undefined);
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ access_token: "biz-token" }))
      .mockResolvedValueOnce(jsonResponse({ routingKeys: [] }));

    await oauthService.completeWithCode("org-1", "p", "the-code");

    expect(stopPluginWorker).toHaveBeenCalledWith("org-1", "p");
    expect(stopPluginWorker.mock.invocationCallOrder[0]).toBeLessThan(
      fetchMock.mock.invocationCallOrder[1],
    );
  });

  it("returns onConnected.ok=false when the worker hook fails", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ access_token: "biz-token" }))
      .mockResolvedValueOnce(jsonResponse({ error: "boom" }, false, 500));

    const result = await oauthService.completeWithCode("org-1", "p", "the-code");

    expect(updateAuthState).toHaveBeenCalled();
    expect(claimRoutes).not.toHaveBeenCalled();
    expect(result).toEqual({ success: true, onConnected: { ok: false, routingKeyCount: 0 } });
  });

  it("throws NOT_FOUND when the instance is missing", async () => {
    findByOrgAndPlugin.mockResolvedValue(null);

    await expect(oauthService.completeWithCode("org-1", "p", "the-code")).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("throws BAD_REQUEST and stores nothing when the exchange fails", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: { message: "bad code" } }, false, 400));

    const promise = oauthService.completeWithCode("org-1", "p", "the-code");
    await expect(promise).rejects.toBeInstanceOf(TRPCError);
    await expect(promise).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "OAuth code exchange failed",
    });

    expect(updateAuthState).not.toHaveBeenCalled();
    expect(upsertInstance).not.toHaveBeenCalled();
    expect(startPluginWorker).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("oauthService.handleCallback", () => {
  it("runs the tokenExchange op when configured", async () => {
    findByPluginId.mockResolvedValue(
      registryPlugin({
        tokenExchange: {
          url: "https://graph.instagram.com/access_token",
          grantType: "ig_exchange_token",
          tokenParam: "access_token",
          includeClientSecret: true,
        },
      }),
    );
    retrieveState.mockResolvedValue({
      pluginId: "p",
      organizationId: "org-1",
      userId: "u-1",
      nonce: "nonce",
      codeVerifier: "verifier",
      createdAt: Date.now(),
    });
    fetchMock
      // authorization_code grant (POST form)
      .mockResolvedValueOnce(jsonResponse({ access_token: "short-lived", token_type: "bearer" }))
      // tokenExchange transform (GET)
      .mockResolvedValueOnce(
        jsonResponse({ access_token: "long-lived", expires_in: 5184000, token_type: "bearer" }),
      )
      // worker /on-connected
      .mockResolvedValueOnce(jsonResponse({ routingKeys: [] }));

    const result = await oauthService.handleCallback("auth-code", "nonce");

    expect(result).toMatchObject({ success: true, pluginId: "p", organizationId: "org-1" });

    const exchangeUrl = new URL(fetchMock.mock.calls[1][0] as string);
    expect(exchangeUrl.origin + exchangeUrl.pathname).toBe(
      "https://graph.instagram.com/access_token",
    );
    expect(exchangeUrl.searchParams.get("grant_type")).toBe("ig_exchange_token");
    expect(exchangeUrl.searchParams.get("access_token")).toBe("short-lived");
    expect(exchangeUrl.searchParams.get("client_secret")).toBe("app-secret");

    expect(updateAuthState).toHaveBeenCalledWith(
      "inst-1",
      "org-1",
      expect.objectContaining({
        credentials: expect.objectContaining({
          accessToken: "long-lived",
          expiresAt: expect.any(Number),
        }),
      }),
    );
  });
});

describe("oauthService.handleCallback tokenExchange failure", () => {
  it("fails the connect and stores nothing when the long-lived exchange fails", async () => {
    findByPluginId.mockResolvedValue(
      registryPlugin({
        tokenExchange: {
          url: "https://graph.instagram.com/access_token",
          grantType: "ig_exchange_token",
          tokenParam: "access_token",
          includeClientSecret: true,
        },
      }),
    );
    retrieveState.mockResolvedValue({
      pluginId: "p",
      organizationId: "org-1",
      userId: "u-1",
      nonce: "nonce",
      codeVerifier: "verifier",
      createdAt: Date.now(),
    });
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ access_token: "short-lived", token_type: "bearer" }))
      .mockResolvedValueOnce(jsonResponse({ error: { code: 190 } }, false, 400));

    const result = await oauthService.handleCallback("auth-code", "nonce");

    expect(result).toMatchObject({ success: false });
    expect(result.error).toMatch(/long-lived/);
    expect(updateAuthState).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("oauthService onConnected credentials", () => {
  it("merges sanitized credentials and account into authState in one write", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ access_token: "biz-token" }))
      .mockResolvedValueOnce(
        jsonResponse({
          routingKeys: [],
          account: { label: "+1 555 0100" },
          credentials: {
            wabaId: "WABA1",
            registrationPin: "123456",
            accessToken: "evil",
            refreshToken: "evil",
            expiresAt: "evil",
            connectedAt: "evil",
            tokenType: "evil",
            scope: "evil",
            numeric: 42,
            "bad-key": "x",
            tooLong: "x".repeat(4097),
          },
        }),
      );

    await oauthService.completeWithCode("org-1", "p", "the-code");

    // Call 1 stores tokens; call 2 is the onConnected merge.
    expect(updateAuthState).toHaveBeenCalledTimes(2);
    expect(updateAuthState).toHaveBeenLastCalledWith("inst-1", "org-1", {
      methodId: "p-oauth",
      account: { label: "+1 555 0100", avatarUrl: undefined },
      credentials: { accessToken: "stored-token", wabaId: "WABA1", registrationPin: "123456" },
    });
  });

  it("caps credentials at 20 keys", async () => {
    const many = Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`k${i}`, "v"]));
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ access_token: "biz-token" }))
      .mockResolvedValueOnce(jsonResponse({ credentials: many }));

    await oauthService.completeWithCode("org-1", "p", "the-code");

    const stored = updateAuthState.mock.calls[1][2].credentials as Record<string, string>;
    expect(Object.keys(stored)).toHaveLength(21); // 20 plugin keys + stored accessToken
  });

  it("still persists account-only results", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ access_token: "biz-token" }))
      .mockResolvedValueOnce(jsonResponse({ account: { label: "@hay" } }));

    await oauthService.completeWithCode("org-1", "p", "the-code");

    expect(updateAuthState).toHaveBeenLastCalledWith("inst-1", "org-1", {
      methodId: "p-oauth",
      account: { label: "@hay", avatarUrl: undefined },
      credentials: { accessToken: "stored-token" },
    });
  });

  it("does not write authState when neither account nor valid credentials are returned", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ access_token: "biz-token" }))
      .mockResolvedValueOnce(jsonResponse({ credentials: { accessToken: "evil", n: 1 } }));

    await oauthService.completeWithCode("org-1", "p", "the-code");

    expect(updateAuthState).toHaveBeenCalledTimes(1);
  });
});

describe("oauthService.initiateOAuth", () => {
  it("rejects plugins whose oauth2 connectFlow is client", async () => {
    findByPluginId.mockResolvedValue(registryPlugin({ connectFlow: "client" }));

    await expect(oauthService.initiateOAuth("p", "org-1", "u-1")).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "This plugin connects from its settings page",
    });
  });
});

describe("oauthService.providerInstallPath", () => {
  it("sends a provider-started install to the dashboard connect link without exchanging anything", async () => {
    findByPluginId.mockResolvedValue({
      ...registryPlugin(),
      manifest: { oauthProviderInstall: true },
    });
    await expect(oauthService.providerInstallPath("hay-plugin-x")).resolves.toBe(
      "/integrations/plugins/hay-plugin-x?connect=1",
    );
    expect(fetchMock).not.toHaveBeenCalled();
    expect(updateAuthState).not.toHaveBeenCalled();
  });

  it("returns null for unknown plugins and for plugins that did not opt in", async () => {
    findByPluginId.mockResolvedValue(null);
    await expect(oauthService.providerInstallPath("nope")).resolves.toBeNull();

    findByPluginId.mockResolvedValue(registryPlugin());
    await expect(oauthService.providerInstallPath("p")).resolves.toBeNull();

    findByPluginId.mockResolvedValue({
      ...registryPlugin({ connectFlow: "client" }),
      manifest: { oauthProviderInstall: true },
    });
    await expect(oauthService.providerInstallPath("p")).resolves.toBeNull();

    findByPluginId.mockResolvedValue({ id: "reg-2", pluginId: "k", metadata: { authMethods: [] } });
    await expect(oauthService.providerInstallPath("k")).resolves.toBeNull();
  });
});

describe("oauthService redirect_uri", () => {
  const base = () => oauthService.getRedirectUri({ pluginId: "p" });

  it("stays the shared callback for plugins that did not opt in", async () => {
    storeState.mockResolvedValue(undefined);
    const { authorizationUrl } = await oauthService.initiateOAuth("p", "org-1", "u-1");
    expect(new URL(authorizationUrl).searchParams.get("redirect_uri")).toBe(base());
    expect(base().endsWith("/oauth/callback")).toBe(true);
  });

  it("names the plugin for oauthProviderInstall plugins, on authorize and on the code exchange", async () => {
    findByPluginId.mockResolvedValue({
      ...registryPlugin({ tokenRequestFormat: "json" }),
      manifest: { oauthProviderInstall: true },
    });
    storeState.mockResolvedValue(undefined);
    const expected = `${base()}/p`;

    const { authorizationUrl } = await oauthService.initiateOAuth("p", "org-1", "u-1");
    expect(new URL(authorizationUrl).searchParams.get("redirect_uri")).toBe(expected);

    retrieveState.mockResolvedValue({
      pluginId: "p",
      organizationId: "org-1",
      userId: "u-1",
      nonce: "nonce",
      createdAt: Date.now(),
    });
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ access_token: "t", token_type: "bearer" }))
      .mockResolvedValueOnce(jsonResponse({ routingKeys: [] }));
    await expect(oauthService.handleCallback("auth-code", "nonce")).resolves.toMatchObject({
      success: true,
    });
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(init.body as string).redirect_uri).toBe(expected);
  });
});

describe("oauthService.initiateOAuth placeholders", () => {
  it("puts the client id in the authorize path when the URL declares {client_id}", async () => {
    findByPluginId.mockResolvedValue(
      registryPlugin({
        authorizationUrl: "https://www.example.com/apps/{client_id}/authorize",
        scopes: [],
      }),
    );
    storeState.mockResolvedValue(undefined);

    const { authorizationUrl, state } = await oauthService.initiateOAuth("p", "org-1", "u-1");

    const url = new URL(authorizationUrl);
    expect(url.origin + url.pathname).toBe("https://www.example.com/apps/app-id/authorize");
    expect(url.searchParams.get("state")).toBe(state);
    expect(url.searchParams.has("scope")).toBe(false);
  });
});

describe("substituteUrlPlaceholders", () => {
  it("fills {client_id} (encoded) and {shop}, and leaves plain URLs alone", () => {
    expect(
      substituteUrlPlaceholders("https://x.test/apps/{client_id}/authorize", {
        shopDomain: undefined,
        clientId: "a b",
      }),
    ).toBe("https://x.test/apps/a%20b/authorize");
    expect(
      substituteUrlPlaceholders("https://{shop}/admin/oauth/authorize", {
        shopDomain: "https://store.myshopify.com/",
        clientId: "id",
      }),
    ).toBe("https://store.myshopify.com/admin/oauth/authorize");
    expect(
      substituteUrlPlaceholders("https://x.test/token", { shopDomain: undefined, clientId: "id" }),
    ).toBe("https://x.test/token");
  });

  it("still requires a store domain for {shop}", () => {
    expect(() =>
      substituteUrlPlaceholders("https://{shop}/token", { shopDomain: "", clientId: "id" }),
    ).toThrow(TRPCError);
  });
});

describe("tokenResponseExtras", () => {
  it("keeps non-standard scalar fields as strings and drops the rest", () => {
    expect(
      tokenResponseExtras({
        access_token: "t",
        refresh_token: "r",
        expires_in: 10,
        token_type: "bearer",
        scope: "a,b",
        user_id: 789,
        store_id: "789",
        live: false,
        nested: { a: 1 },
        list: [1],
        empty: "",
        "bad-key": "x",
        huge: "x".repeat(4097),
        nan: Number.NaN,
      }),
    ).toEqual({ user_id: "789", store_id: "789", live: "false" });
  });

  it("returns undefined when there is nothing extra", () => {
    expect(tokenResponseExtras({ access_token: "t" })).toBeUndefined();
    expect(tokenResponseExtras(null)).toBeUndefined();
  });
});

describe("oauthService.handleCallback exchange encoding", () => {
  beforeEach(() => {
    retrieveState.mockResolvedValue({
      pluginId: "p",
      organizationId: "org-1",
      userId: "u-1",
      nonce: "nonce",
      codeVerifier: "verifier",
      createdAt: Date.now(),
    });
  });

  it("posts JSON when the method declares tokenRequestFormat json and keeps token extras", async () => {
    findByPluginId.mockResolvedValue(
      registryPlugin({
        tokenUrl: "https://x.test/apps/authorize/token",
        tokenRequestFormat: "json",
      }),
    );
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({
          access_token: "store-token",
          token_type: "bearer",
          scope: "read_products,write_orders",
          user_id: 789,
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ routingKeys: [] }));

    const result = await oauthService.handleCallback("auth-code", "nonce");
    expect(result).toMatchObject({ success: true });

    const [tokenUrl, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(tokenUrl).toBe("https://x.test/apps/authorize/token");
    expect((init.headers as Record<string, string>)["Content-Type"]).toBe("application/json");
    expect(JSON.parse(init.body as string)).toMatchObject({
      grant_type: "authorization_code",
      code: "auth-code",
      client_id: "app-id",
      client_secret: "app-secret",
    });

    expect(updateAuthState).toHaveBeenCalledWith(
      "inst-1",
      "org-1",
      expect.objectContaining({
        credentials: expect.objectContaining({
          accessToken: "store-token",
          scope: "read_products,write_orders",
          user_id: "789",
        }),
      }),
    );
  });

  it("stays form-encoded by default", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ access_token: "t" }))
      .mockResolvedValueOnce(jsonResponse({ routingKeys: [] }));

    await oauthService.handleCallback("auth-code", "nonce");

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect((init.headers as Record<string, string>)["Content-Type"]).toBe(
      "application/x-www-form-urlencoded",
    );
    expect(new URLSearchParams(init.body as string).get("code")).toBe("auth-code");
  });

  it("never lets a token extra overwrite core's own credential keys", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ access_token: "real", accessToken: "evil" }))
      .mockResolvedValueOnce(jsonResponse({ routingKeys: [] }));

    await oauthService.handleCallback("auth-code", "nonce");

    const stored = updateAuthState.mock.calls[0][2].credentials as Record<string, unknown>;
    expect(stored.accessToken).toBe("real");
  });
});

describe("oauthService.refreshToken", () => {
  it("lets concurrent refreshes spend the refresh token once and skips one that is no longer due", async () => {
    const now = Math.floor(Date.now() / 1000);
    const stored = instance({
      authState: {
        methodId: "p-oauth",
        credentials: { accessToken: "old", refreshToken: "refresh-1", expiresAt: now + 30 },
      },
    });
    findByOrgAndPlugin.mockImplementation(async () => stored);
    updateAuthState.mockImplementation(async (_id: string, _org: string, authState: never) => {
      stored.authState = authState;
    });
    fetchMock.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      return jsonResponse({ access_token: "new", refresh_token: "refresh-2", expires_in: 3600 });
    });

    const results = await Promise.all([
      oauthService.refreshToken("org-1", "p", { onlyIfExpiringWithinSeconds: 300 }),
      oauthService.refreshToken("org-1", "p", { onlyIfExpiringWithinSeconds: 300 }),
      oauthService.refreshToken("org-1", "p", { onlyIfExpiringWithinSeconds: 300 }),
    ]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(results.filter((tokens) => tokens !== null)).toHaveLength(1);
    expect(stored.authState.credentials).toMatchObject({
      accessToken: "new",
      refreshToken: "refresh-2",
    });
  });
});

describe("oauthService non-standard flow options", () => {
  const FORM = "application/x-www-form-urlencoded";
  const redirectUri = () => oauthService.getRedirectUri({ pluginId: "p" });
  const encoded = (value: string) => new URLSearchParams({ v: value }).toString().slice(2);

  /** The n-th provider request: its URL and init, without the SSRF wrapper's timeout. */
  const request = (index = 0) => {
    const [url, init] = fetchMock.mock.calls[index] as [string, RequestInit];
    return { url, init, headers: init.headers as Record<string, string> };
  };

  const expectState = (codeVerifier?: string) =>
    retrieveState.mockResolvedValue({
      pluginId: "p",
      organizationId: "org-1",
      userId: "u-1",
      nonce: "nonce",
      codeVerifier,
      createdAt: Date.now(),
    });

  /** An instance holding a refresh token, written back to by updateAuthState. */
  function refreshable(credentials: Record<string, unknown> = {}) {
    const stored = instance({
      authState: {
        methodId: "p-oauth",
        credentials: { accessToken: "old", refreshToken: "refresh-1", ...credentials },
      },
    });
    findByOrgAndPlugin.mockImplementation(async () => stored);
    updateAuthState.mockImplementation(async (_id: string, _org: string, authState: never) => {
      stored.authState = authState;
    });
    return stored;
  }

  describe("defaults (standard OAuth 2.0): requests are unchanged", () => {
    it("builds the same authorize URL", async () => {
      storeState.mockResolvedValue(undefined);

      const { authorizationUrl } = await oauthService.initiateOAuth("p", "org-1", "u-1");

      expect(authorizationUrl).toBe(
        "https://example.com/authorize?client_id=app-id" +
          `&redirect_uri=${encoded(redirectUri())}` +
          "&response_type=code&state=nonce-123&scope=s1" +
          "&code_challenge=challenge&code_challenge_method=S256",
      );
      expect(redirectUri().endsWith("/oauth/callback")).toBe(true);
    });

    it("sends the same code exchange", async () => {
      expectState("verifier");
      fetchMock
        .mockResolvedValueOnce(jsonResponse({ access_token: "t" }))
        .mockResolvedValueOnce(jsonResponse({ routingKeys: [] }));

      await oauthService.handleCallback("auth-code", "nonce");

      expect(request().url).toBe(TOKEN_URL);
      expect(request().init).toEqual({
        method: "POST",
        headers: { "Content-Type": FORM, Accept: "application/json" },
        body:
          "grant_type=authorization_code&code=auth-code" +
          `&redirect_uri=${encoded(redirectUri())}` +
          "&client_id=app-id&client_secret=app-secret&code_verifier=verifier",
      });
    });

    it("sends the same refresh", async () => {
      const stored = refreshable();
      fetchMock.mockResolvedValueOnce(jsonResponse({ access_token: "new", expires_in: 3600 }));

      await oauthService.refreshToken("org-1", "p");

      expect(request().url).toBe(TOKEN_URL);
      expect(request().init).toEqual({
        method: "POST",
        headers: { "Content-Type": FORM },
        body: "grant_type=refresh_token&refresh_token=refresh-1&client_id=app-id&client_secret=app-secret",
      });
      // No new refresh token in the answer: the stored one is kept.
      expect(stored.authState.credentials).toMatchObject({
        accessToken: "new",
        refreshToken: "refresh-1",
      });
    });
  });

  it("clientIdParam renames the client id on the authorize URL only", async () => {
    findByPluginId.mockResolvedValue(registryPlugin({ clientIdParam: "client_key" }));
    storeState.mockResolvedValue(undefined);
    expectState();
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ access_token: "t" }))
      .mockResolvedValueOnce(jsonResponse({ routingKeys: [] }));

    const { authorizationUrl } = await oauthService.initiateOAuth("p", "org-1", "u-1");
    const params = new URL(authorizationUrl).searchParams;
    expect(params.get("client_key")).toBe("app-id");
    expect(params.has("client_id")).toBe(false);
    expect(params.get("state")).toBe("nonce-123");

    await oauthService.handleCallback("auth-code", "nonce");
    expect(new URLSearchParams(request().init.body as string).get("client_id")).toBe("app-id");
  });

  it("clientIdParam cannot take the place of a parameter core owns", async () => {
    findByPluginId.mockResolvedValue(registryPlugin({ clientIdParam: "state" }));
    storeState.mockResolvedValue(undefined);

    const { authorizationUrl } = await oauthService.initiateOAuth("p", "org-1", "u-1");

    expect(new URL(authorizationUrl).searchParams.getAll("state")).toEqual(["nonce-123"]);
  });

  it("redirectUriTrailingSlash ends the redirect URI with a slash, on authorize and on the exchange", async () => {
    findByPluginId.mockResolvedValue(registryPlugin({ redirectUriTrailingSlash: true }));
    storeState.mockResolvedValue(undefined);
    expectState();
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ access_token: "t" }))
      .mockResolvedValueOnce(jsonResponse({ routingKeys: [] }));
    const expected = `${redirectUri()}/`;
    expect(expected.endsWith("/oauth/callback/")).toBe(true);

    const { authorizationUrl } = await oauthService.initiateOAuth("p", "org-1", "u-1");
    expect(new URL(authorizationUrl).searchParams.get("redirect_uri")).toBe(expected);

    await oauthService.handleCallback("auth-code", "nonce");
    expect(new URLSearchParams(request().init.body as string).get("redirect_uri")).toBe(expected);
  });

  it("redirectUriTrailingSlash follows the plugin-named callback and never doubles the slash", () => {
    const method = { redirectUriTrailingSlash: true };
    expect(
      oauthService.getRedirectUri(
        { pluginId: "p", manifest: { oauthProviderInstall: true } },
        method,
      ),
    ).toBe(`${redirectUri()}/p/`);

    const previous = process.env.OAUTH_REDIRECT_URI;
    process.env.OAUTH_REDIRECT_URI = "https://api.example.com/oauth/callback/";
    try {
      expect(oauthService.getRedirectUri({ pluginId: "p" }, method)).toBe(
        "https://api.example.com/oauth/callback/",
      );
    } finally {
      if (previous === undefined) delete process.env.OAUTH_REDIRECT_URI;
      else process.env.OAUTH_REDIRECT_URI = previous;
    }
  });

  it("codeParam renames the code field of a JSON exchange", async () => {
    findByPluginId.mockResolvedValue(
      registryPlugin({ codeParam: "auth_code", tokenRequestFormat: "json" }),
    );
    expectState();
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ access_token: "t" }))
      .mockResolvedValueOnce(jsonResponse({ routingKeys: [] }));

    await oauthService.handleCallback("auth-code", "nonce");

    expect(request().headers["Content-Type"]).toBe("application/json");
    expect(JSON.parse(request().init.body as string)).toEqual({
      grant_type: "authorization_code",
      auth_code: "auth-code",
      redirect_uri: redirectUri(),
      client_id: "app-id",
      client_secret: "app-secret",
    });
  });

  describe("tokenResponse envelope", () => {
    const envelope = { tokenResponse: { dataPath: "data", errorCodePath: "code" } };

    it("reads the tokens from dataPath and keeps the extra fields beside them", async () => {
      findByPluginId.mockResolvedValue(registryPlugin(envelope));
      expectState();
      fetchMock
        .mockResolvedValueOnce(
          jsonResponse({
            code: 0,
            message: "OK",
            request_id: "req-1",
            data: {
              access_token: "act-1",
              refresh_token: "rft-1",
              expires_in: 86400,
              refresh_token_expires_in: 31536000,
              open_id: "biz-1",
              scope: "user.info.basic,message.list.read",
            },
          }),
        )
        .mockResolvedValueOnce(jsonResponse({ routingKeys: [] }));

      await expect(oauthService.handleCallback("auth-code", "nonce")).resolves.toMatchObject({
        success: true,
      });

      const [, , authState] = updateAuthState.mock.calls[0] as [
        string,
        string,
        { credentials: Record<string, unknown> },
      ];
      expect(authState.credentials).toMatchObject({
        accessToken: "act-1",
        refreshToken: "rft-1",
        open_id: "biz-1",
        refresh_token_expires_in: "31536000",
        scope: "user.info.basic,message.list.read",
      });
      const now = Math.floor(Date.now() / 1000);
      expect(authState.credentials.expiresAt).toBeGreaterThan(now + 86000);
      // Envelope fields outside dataPath are not credentials.
      expect(authState.credentials).not.toHaveProperty("request_id");
      expect(authState.credentials).not.toHaveProperty("message");
    });

    it("fails the connect on a non-zero code, even with HTTP 200, and stores nothing", async () => {
      findByPluginId.mockResolvedValue(registryPlugin(envelope));
      expectState();
      fetchMock.mockResolvedValueOnce(
        jsonResponse({ code: 40002, message: "auth_code is invalid", data: {} }),
      );

      await expect(oauthService.handleCallback("auth-code", "nonce")).resolves.toMatchObject({
        success: false,
        error: "Token endpoint returned error code 40002",
      });
      expect(updateAuthState).not.toHaveBeenCalled();
      expect(upsertInstance).not.toHaveBeenCalled();
    });

    it("fails the connect when the data object or its access token is missing", async () => {
      findByPluginId.mockResolvedValue(registryPlugin(envelope));
      for (const body of [{ code: 0 }, { code: 0, data: { open_id: "biz-1" } }]) {
        expectState();
        fetchMock.mockResolvedValueOnce(jsonResponse(body));
        await expect(oauthService.handleCallback("auth-code", "nonce")).resolves.toMatchObject({
          success: false,
        });
      }
      expect(updateAuthState).not.toHaveBeenCalled();
    });
  });

  describe("refreshTokenUrl", () => {
    const REFRESH_URL = "https://api.example.com/oauth2/refresh_token/";
    const wrappedJson = {
      tokenRequestFormat: "json",
      refreshTokenUrl: REFRESH_URL,
      tokenResponse: { dataPath: "data", errorCodePath: "code" },
    };

    it("refreshes there as JSON, reads the envelope and stores the rotated refresh token", async () => {
      findByPluginId.mockResolvedValue(registryPlugin(wrappedJson));
      const stored = refreshable({ open_id: "biz-1", businessId: "biz-1", connectedAt: 111 });
      fetchMock.mockResolvedValueOnce(
        jsonResponse({
          code: 0,
          message: "OK",
          data: { access_token: "act-2", refresh_token: "rft-2", expires_in: 86400 },
        }),
      );

      await expect(oauthService.refreshToken("org-1", "p")).resolves.toMatchObject({
        access_token: "act-2",
        refresh_token: "rft-2",
      });

      expect(request().url).toBe(REFRESH_URL);
      expect(request().headers).toEqual({ "Content-Type": "application/json" });
      expect(JSON.parse(request().init.body as string)).toEqual({
        grant_type: "refresh_token",
        refresh_token: "refresh-1",
        client_id: "app-id",
        client_secret: "app-secret",
      });
      expect(stored.authState.credentials).toMatchObject({
        accessToken: "act-2",
        refreshToken: "rft-2",
        open_id: "biz-1",
        businessId: "biz-1",
        connectedAt: 111,
      });
    });

    it("keeps the stored tokens when the provider answers a non-zero code", async () => {
      findByPluginId.mockResolvedValue(registryPlugin(wrappedJson));
      const stored = refreshable();
      fetchMock.mockResolvedValueOnce(jsonResponse({ code: 40105, message: "expired", data: {} }));

      await expect(oauthService.refreshToken("org-1", "p")).rejects.toThrow(
        "Token endpoint returned error code 40105",
      );
      expect(updateAuthState).not.toHaveBeenCalled();
      expect(stored.authState.credentials).toMatchObject({
        accessToken: "old",
        refreshToken: "refresh-1",
      });
    });
  });

  describe("tokenEndpointAuth basic and tokenRequestHeaders", () => {
    const basicWithHeader = {
      tokenEndpointAuth: "basic",
      tokenRequestHeaders: { "enable-jwt": "1" },
    };
    const basic = `Basic ${Buffer.from("app-id:app-secret").toString("base64")}`;

    it("sends the client credentials as HTTP Basic, not in the body, on the code exchange", async () => {
      findByPluginId.mockResolvedValue(registryPlugin(basicWithHeader));
      expectState("verifier");
      fetchMock
        .mockResolvedValueOnce(jsonResponse({ access_token: "t" }))
        .mockResolvedValueOnce(jsonResponse({ routingKeys: [] }));

      await oauthService.handleCallback("auth-code", "nonce");

      expect(request().headers).toEqual({
        "enable-jwt": "1",
        "Content-Type": FORM,
        Accept: "application/json",
        Authorization: basic,
      });
      expect(request().init.body).toBe(
        "grant_type=authorization_code&code=auth-code" +
          `&redirect_uri=${encoded(redirectUri())}&code_verifier=verifier`,
      );
    });

    it("does the same on the refresh", async () => {
      findByPluginId.mockResolvedValue(registryPlugin(basicWithHeader));
      refreshable();
      fetchMock.mockResolvedValueOnce(
        jsonResponse({ access_token: "new", refresh_token: "refresh-2", expires_in: 21600 }),
      );

      await oauthService.refreshToken("org-1", "p");

      expect(request().headers).toEqual({
        "enable-jwt": "1",
        "Content-Type": FORM,
        Authorization: basic,
      });
      expect(request().init.body).toBe("grant_type=refresh_token&refresh_token=refresh-1");
    });

    it("refuses Basic auth without a client secret instead of sending half a credential", async () => {
      findByPluginId.mockResolvedValue(registryPlugin(basicWithHeader));
      resolveConfigWithEnv.mockReturnValue({
        values: {},
        metadata: { clientId: { value: "app-id" }, clientSecret: { value: "" } },
      });
      refreshable();

      await expect(oauthService.refreshToken("org-1", "p")).rejects.toThrow(
        "OAuth client secret not configured",
      );
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("never lets a declared header replace one core sets", async () => {
      findByPluginId.mockResolvedValue(
        registryPlugin({
          tokenRequestHeaders: {
            authorization: "Bearer evil",
            "content-type": "text/plain",
            Host: "evil.example",
            "x-extra": "kept",
          },
        }),
      );
      refreshable();
      fetchMock.mockResolvedValueOnce(jsonResponse({ access_token: "new" }));

      await oauthService.refreshToken("org-1", "p");

      expect(request().headers).toEqual({ "x-extra": "kept", "Content-Type": FORM });
    });
  });

  describe("refresh URL placeholders", () => {
    it("fills {shop} in the token URL before refreshing, as the code exchange does", async () => {
      findByPluginId.mockResolvedValue(
        registryPlugin({ tokenUrl: "https://{shop}.helpdesk.example/oauth/token" }),
      );
      resolveConfigWithEnv.mockReturnValue({
        values: { shopDomain: "acme" },
        metadata: { clientId: { value: "app-id" }, clientSecret: { value: "app-secret" } },
      });
      refreshable();
      fetchMock.mockResolvedValueOnce(jsonResponse({ access_token: "new", expires_in: 86400 }));

      await oauthService.refreshToken("org-1", "p");

      expect(request().url).toBe("https://acme.helpdesk.example/oauth/token");
    });

    it("asks for the store domain instead of calling a URL with the placeholder in it", async () => {
      findByPluginId.mockResolvedValue(
        registryPlugin({ tokenUrl: "https://{shop}.helpdesk.example/oauth/token" }),
      );
      refreshable();

      await expect(oauthService.refreshToken("org-1", "p")).rejects.toMatchObject({
        code: "BAD_REQUEST",
        message: expect.stringContaining("store domain"),
      });
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });
});
