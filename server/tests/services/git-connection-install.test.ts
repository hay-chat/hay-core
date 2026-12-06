import { describe, it, expect, jest, beforeEach, afterEach } from "@jest/globals";

const mockConfig = {
  plugins: { allowCustomPlugins: true, maxUploadSizeMB: 5 },
  github: { appId: "1", appPrivateKey: "k", appName: "hay", clientId: "cid", clientSecret: "csec" },
};
jest.mock("@server/config/env", () => ({ config: mockConfig }));
jest.mock("@server/lib/logger", () => ({
  createLogger: () => ({ debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }),
}));
jest.mock("@server/database/data-source", () => ({ AppDataSource: { getRepository: () => ({}) } }));
jest.mock("@server/entities/plugin-registry.entity", () => ({ PluginRegistry: class {} }));
jest.mock("@server/repositories/plugin-registry.repository", () => ({
  pluginRegistryRepository: {},
}));
jest.mock("@server/services/storage.service", () => ({ storageService: {} }));
jest.mock("@server/services/plugin-manager.service", () => ({
  assertCustomPluginsAllowed: () => {},
  pluginManagerService: {},
}));
jest.mock("@server/lib/git/tarball", () => ({}));

const states = new Map<string, unknown>();
jest.mock("@server/services/oauth-state.service", () => ({
  oauthStateService: {
    generateNonce: () => "n",
    storeState: async () => "n",
    // single use, like GETDEL
    retrieveState: async (nonce: string) => {
      const v = states.get(nonce) ?? null;
      states.delete(nonce);
      return v;
    },
  },
}));

const findByInstallationId = jest.fn<(p: string, id: string) => Promise<unknown>>();
const createConnection = jest.fn<(data: { installationId: string }) => Promise<unknown>>();
jest.mock("@server/repositories/git-connection.repository", () => ({
  gitConnectionRepository: { findByInstallationId, createConnection },
}));

// Real provider, mocked GitHub HTTP
jest.mock("jsonwebtoken", () => ({ sign: () => "app-jwt" }));

import { gitConnectionService } from "@server/services/git-connection.service";

const ORG = "org-1";
const USER = "user-1";
const fetchMock = jest.fn<(url: string, init?: unknown) => Promise<Response>>();
const realFetch = global.fetch;

const json = (body: unknown, status = 200) =>
  Promise.resolve(new Response(JSON.stringify(body), { status }));

/** GitHub: token exchange, user installations, installation details. */
function mockGitHub(userInstallations: number[], tokenOk = true) {
  fetchMock.mockImplementation((url: string) => {
    if (url.startsWith("https://github.com/login/oauth/access_token")) {
      return json(tokenOk ? { access_token: "ghu_x" } : { error: "bad_verification_code" });
    }
    if (url.includes("/user/installations")) {
      return json({ installations: userInstallations.map((id) => ({ id })) });
    }
    if (url.includes("/app/installations/")) {
      return json({
        account: { login: "acme", type: "Organization" },
        permissions: {},
        repository_selection: "all",
      });
    }
    return json({}, 404);
  });
}

const putState = (overrides: Record<string, unknown> = {}) =>
  states.set("st", {
    pluginId: "github-app-install",
    organizationId: ORG,
    userId: USER,
    nonce: "st",
    createdAt: Date.now(),
    ...overrides,
  });

const install = (opts: { code?: string; state?: string; org?: string; user?: string } = {}) =>
  gitConnectionService.handleInstallation(
    "42",
    "code" in opts ? opts.code : "c",
    "state" in opts ? opts.state : "st",
    opts.org ?? ORG,
    opts.user ?? USER,
  );

describe("handleInstallation", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    states.clear();
    global.fetch = fetchMock as unknown as typeof fetch;
    findByInstallationId.mockResolvedValue(null);
    createConnection.mockImplementation(async (d) => ({ id: "conn", ...d }));
  });
  afterEach(() => {
    global.fetch = realFetch;
  });

  it("refuses an install with no state or code", async () => {
    mockGitHub([42]);
    await expect(install({ state: undefined })).rejects.toThrow(/Hay settings/);
    putState();
    await expect(install({ code: undefined })).rejects.toThrow(/Hay settings/);
    expect(createConnection).not.toHaveBeenCalled();
  });

  it("refuses a state minted for another organization or user", async () => {
    mockGitHub([42]);
    putState({ organizationId: "org-2" });
    await expect(install()).rejects.toThrow(/expired or invalid/);
    putState({ userId: "user-2" });
    await expect(install()).rejects.toThrow(/expired or invalid/);
    expect(createConnection).not.toHaveBeenCalled();
  });

  it("refuses a reused state", async () => {
    mockGitHub([42]);
    putState();
    await install();
    await expect(install()).rejects.toThrow(/expired or invalid/);
    expect(createConnection).toHaveBeenCalledTimes(1);
  });

  it("refuses when the GitHub user cannot see the installation", async () => {
    mockGitHub([7, 8]);
    putState();
    await expect(install()).rejects.toThrow(/does not have access/);
    expect(createConnection).not.toHaveBeenCalled();
  });

  it("refuses a code GitHub rejects", async () => {
    mockGitHub([42], false);
    putState();
    await expect(install()).rejects.toThrow(/authorization failed/);
    expect(createConnection).not.toHaveBeenCalled();
  });

  it("creates the connection on the happy path", async () => {
    mockGitHub([42]);
    putState();
    const conn = (await install()) as { installationId: string };
    expect(conn.installationId).toBe("42");
    expect(createConnection).toHaveBeenCalledTimes(1);
  });
});
