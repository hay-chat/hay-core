/**
 * Application-only access (OAuth client assertion): connect, renewal, and moving
 * connections that hold a non-expiring token.
 */
import { createHash, createPublicKey, generateKeyPairSync } from "crypto";
import jwt from "jsonwebtoken";

const findByPluginId = jest.fn();
const findByOrgAndPlugin = jest.fn();
const updateAuthState = jest.fn();
const retrieveState = jest.fn();
const resolveConfigWithEnv = jest.fn();

jest.mock("@server/utils/ssrf", () => ({
  safeFetch: (url: string, init: RequestInit & { timeoutMs: number }) => {
    const { timeoutMs: _timeoutMs, ...rest } = init;
    return global.fetch(url, rest);
  },
}));
jest.mock("@server/repositories/plugin-registry.repository", () => ({
  pluginRegistryRepository: { findByPluginId },
}));
jest.mock("@server/repositories/plugin-instance.repository", () => ({
  pluginInstanceRepository: { findByOrgAndPlugin, updateAuthState },
}));
jest.mock("@server/repositories/plugin-webhook-route.repository", () => ({
  pluginWebhookRouteRepository: {
    claimRoutes: jest.fn().mockResolvedValue({ conflicts: [], previousOwners: [] }),
  },
}));
jest.mock("@server/services/plugin-manager.service", () => ({
  pluginManagerService: {
    stopPluginWorker: jest.fn(),
    startPluginWorker: jest.fn().mockRejectedValue(new Error("no worker in this test")),
  },
}));
jest.mock("@server/services/oauth-state.service", () => ({
  oauthStateService: { retrieveState },
}));
jest.mock("@server/lib/config-resolver", () => ({
  resolveConfigWithEnv,
  resolveConfigForWorker: (config: Record<string, unknown> | undefined) => config ?? {},
}));

import { oauthService } from "../../services/oauth.service";
import type { AuthState } from "../../types/plugin-sdk.types";

const KEY_ENV = "TEST_APP_PRIVATE_KEY";
/** What the connecting browser holds; the stored state keeps its hash. */
const BINDING = "browser-binding";
const TOKEN_URL = "https://store.example.com/admin/oauth/access_token";
const CHECK_URL = "https://store.example.com/admin/oauth/access_scopes.json";

// RS256: the key type the script generates and Shopify accepts for new keys.
const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PRIVATE_JWK = JSON.stringify({
  ...keys.privateKey.export({ format: "jwk" }),
  kid: "k1",
  alg: "RS256",
});

function plugin(overrides: Record<string, unknown> = {}) {
  return {
    id: "reg-1",
    pluginId: "p",
    sourceType: "core",
    manifest: { permissions: { env: [KEY_ENV] }, oauthHosts: ["*.example.com"] },
    metadata: {
      configSchema: {},
      authMethods: [
        {
          id: "p-oauth",
          type: "oauth2",
          tokenUrl: "https://{shop}/admin/oauth/access_token",
          clientId: "clientId",
          clientSecret: "clientSecret",
          clientAssertion: {
            privateKeyEnv: KEY_ENV,
            codeExchangeParams: { expiring: "1", client_id: "not-allowed" },
            existingTokenCheck: {
              url: "https://{shop}/admin/oauth/access_scopes.json",
              header: "X-Access-Token",
            },
          },
        },
      ],
    },
    ...overrides,
  };
}

let stored: {
  id: string;
  organizationId: string;
  config: Record<string, unknown>;
  authMethod: string;
  authState: AuthState | null;
};

function connection(credentials: Record<string, unknown>, appGrant?: AuthState["appGrant"]) {
  stored.authState = { methodId: "p-oauth", credentials, ...(appGrant ? { appGrant } : {}) };
}

function resolved(clientIdSource: "env" | "database" = "env", shopDomain = "store.example.com") {
  resolveConfigWithEnv.mockReturnValue({
    values: { shopDomain },
    metadata: {
      clientId: { value: "app-id", source: clientIdSource },
      clientSecret: { value: "app-secret", source: clientIdSource },
    },
  });
}

const response = (body: unknown, status = 200) => ({
  ok: status < 400,
  status,
  json: async () => body,
  text: async () => JSON.stringify(body),
});

const fetchMock = jest.fn();
const now = () => Math.floor(Date.now() / 1000);

/** A provider that accepts the stored token and issues application tokens. */
function provider(url: string) {
  if (url === CHECK_URL) return response({ access_scopes: [] });
  return response({ access_token: "app-token", scope: "read_orders", expires_in: 3599 });
}

beforeEach(() => {
  jest.resetAllMocks();
  process.env[KEY_ENV] = PRIVATE_JWK;
  global.fetch = fetchMock as unknown as typeof fetch;
  stored = {
    id: "inst-1",
    organizationId: "org-1",
    config: {},
    authMethod: "oauth",
    authState: null,
  };
  connection({ accessToken: "offline-token", connectedAt: 5 });
  resolved();
  findByPluginId.mockResolvedValue(plugin());
  findByOrgAndPlugin.mockImplementation(async () => structuredClone(stored));
  updateAuthState.mockImplementation(async (_id: string, _org: string, authState: AuthState) => {
    stored.authState = authState;
  });
  fetchMock.mockImplementation(async (url: string) => provider(url));
});

afterAll(() => {
  delete process.env[KEY_ENV];
});

const renew = () => oauthService.refreshToken("org-1", "p", { onlyIfExpiringWithinSeconds: 300 });

const bodyOf = (call: number) => new URLSearchParams(fetchMock.mock.calls[call][1].body as string);

describe("moving a connection with a non-expiring token", () => {
  it("checks the stored token on the configured account, then stores an application token", async () => {
    await expect(renew()).resolves.toMatchObject({ access_token: "app-token" });

    expect(fetchMock.mock.calls[0][0]).toBe(CHECK_URL);
    expect(fetchMock.mock.calls[0][1].headers["X-Access-Token"]).toBe("offline-token");
    expect(fetchMock.mock.calls[1][0]).toBe(TOKEN_URL);
    expect(stored.authState).toMatchObject({
      appGrant: { tokenUrl: TOKEN_URL },
      credentials: { accessToken: "app-token", connectedAt: 5, scope: "read_orders" },
    });
    expect(stored.authState!.credentials.expiresAt).toBeGreaterThan(now() + 3500);
  });

  it("signs the assertion the token endpoint expects and sends no client secret", async () => {
    await renew();

    const body = bodyOf(1);
    expect(body.get("grant_type")).toBe("client_credentials");
    expect(body.get("client_id")).toBe("app-id");
    expect(body.get("client_secret")).toBeNull();
    expect(body.get("client_assertion_type")).toBe(
      "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
    );
    const assertion = body.get("client_assertion")!;
    const claims = jwt.verify(assertion, createPublicKey(keys.privateKey), {
      algorithms: ["RS256"],
      audience: TOKEN_URL,
      issuer: "app-id",
      subject: "app-id",
    }) as jwt.JwtPayload;
    expect(claims.exp! - claims.iat!).toBeLessThanOrEqual(300);
    expect(claims.jti).toBeTruthy();
    expect(jwt.decode(assertion, { complete: true })!.header.kid).toBe("k1");
  });

  it("does nothing the second time", async () => {
    await renew();
    fetchMock.mockClear();

    await expect(renew()).resolves.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("requests no token for an account the stored token does not belong to", async () => {
    resolved("env", "other-store.example.com");
    fetchMock.mockResolvedValue(response({ errors: "Invalid API key" }, 401));

    await expect(renew()).rejects.toThrow("refused");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(stored.authState!.credentials.accessToken).toBe("offline-token");
  });

  it("keeps the stored token when the provider refuses the assertion", async () => {
    fetchMock.mockImplementation(async (url: string) =>
      url === CHECK_URL ? response({}) : response({ error: "invalid_client" }, 401),
    );

    await expect(renew()).rejects.toThrow("Application token request failed: 401");
    expect(updateAuthState).not.toHaveBeenCalled();
  });

  it("leaves a disconnect that happened during the requests in place", async () => {
    fetchMock.mockImplementation(async (url: string) => {
      stored.authState = null;
      return provider(url);
    });

    await expect(renew()).resolves.toBeNull();
    expect(updateAuthState).not.toHaveBeenCalled();
  });

  it.each([
    ["the key is unset", () => delete process.env[KEY_ENV]],
    ["the organization uses its own app", () => resolved("database")],
    [
      "the plugin is not core-shipped",
      () => findByPluginId.mockResolvedValue(plugin({ sourceType: "uploaded" })),
    ],
  ])("changes nothing when %s", async (_case, arrange) => {
    arrange();

    await expect(renew()).resolves.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(updateAuthState).not.toHaveBeenCalled();
  });

  it("says which setting is wrong without quoting the key", async () => {
    process.env[KEY_ENV] = '{"d":"super-secret-value"';

    const error = await renew().catch((e: Error) => e);
    expect((error as Error).message).toContain(`${KEY_ENV} is not a usable private key`);
    expect((error as Error).message).not.toContain("super-secret-value");
  });
});

describe("renewing an application-access connection", () => {
  const grant = { tokenUrl: TOKEN_URL };

  it("requests one new token for concurrent callers, including after expiry", async () => {
    connection({ accessToken: "stale", expiresAt: now() - 60 }, grant);

    await Promise.all([renew(), renew(), renew()]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(stored.authState!.credentials.accessToken).toBe("app-token");
  });

  it("refuses once the configured domain is no longer the connected one", async () => {
    connection({ accessToken: "stale", expiresAt: now() - 60 }, grant);
    resolved("env", "victim.example.com");

    await expect(renew()).rejects.toThrow("reconnect");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does nothing for an organization that has since switched to its own app", async () => {
    connection({ accessToken: "stale", expiresAt: now() - 60 }, grant);
    resolved("database");

    await expect(renew()).resolves.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("reports that it is not configured when the key is gone", async () => {
    connection({ accessToken: "stale", expiresAt: now() - 60 }, grant);
    delete process.env[KEY_ENV];

    await expect(renew()).rejects.toThrow(`set ${KEY_ENV}`);
  });
});

describe("connect", () => {
  beforeEach(() => {
    connection({});
    retrieveState.mockResolvedValue({
      pluginId: "p",
      organizationId: "org-1",
      bindingHash: createHash("sha256").update(BINDING).digest("hex"),
    });
    fetchMock.mockResolvedValue(
      response({ access_token: "short", refresh_token: "refresh", expires_in: 3600 }),
    );
  });

  it("asks for an expiring token, drops its refresh token and records the authorized account", async () => {
    await expect(oauthService.handleCallback("code", "nonce", BINDING)).resolves.toMatchObject({
      success: true,
    });

    expect(bodyOf(0).get("expiring")).toBe("1");
    expect(bodyOf(0).get("client_id")).toBe("app-id");
    expect(stored.authState!.appGrant).toEqual({ tokenUrl: TOKEN_URL });
    expect(stored.authState!.credentials.accessToken).toBe("short");
    expect(stored.authState!.credentials.refreshToken).toBeUndefined();
  });

  it.each([
    ["the key is unset", () => delete process.env[KEY_ENV]],
    ["the organization uses its own app", () => resolved("database")],
  ])("exchanges the code as before when %s", async (_case, arrange) => {
    arrange();

    await oauthService.handleCallback("code", "nonce", BINDING);

    expect(bodyOf(0).get("expiring")).toBeNull();
    expect(stored.authState!.appGrant).toBeUndefined();
    expect(stored.authState!.credentials.refreshToken).toBe("refresh");
  });
});
