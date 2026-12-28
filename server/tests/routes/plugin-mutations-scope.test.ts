import { describe, it, expect, jest, beforeEach } from "@jest/globals";

/**
 * Plugin and git-connection mutations install or configure plugin code, so
 * they require the plugins:manage scope (admins/owners), not just a session.
 */

jest.mock("@server/lib/logger", () => ({
  createLogger: () => ({ debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }),
}));
jest.mock("@server/services/audit-log.service", () => ({
  auditLogService: { logPermissionDenied: jest.fn(), record: jest.fn() },
}));
jest.mock("@server/trpc", () => {
  const auth = jest.requireActual<typeof import("@server/trpc/middleware/auth")>(
    "@server/trpc/middleware/auth",
  );
  return { authenticatedProcedure: auth.protectedProcedure, scopedProcedure: auth.scopedProcedure };
});

const syncPlugin = jest.fn<(id: string, org: string) => Promise<unknown>>();
const installPluginFromRepo = jest.fn<(params: unknown) => Promise<unknown>>();
jest.mock("@server/services/git-connection.service", () => ({
  gitConnectionService: { syncPlugin, installPluginFromRepo },
}));

const getPlugin = jest.fn<(id: string) => unknown>();
const assertCustomPluginsAllowed = jest.fn();
jest.mock("@server/services/plugin-manager.service", () => ({
  pluginManagerService: {
    getPlugin,
    needsInstallation: () => false,
    needsBuilding: () => false,
  },
  isPluginVisibleToOrganization: jest.requireActual<
    typeof import("@server/services/plugin-manager.service")
  >("@server/services/plugin-manager.service").isPluginVisibleToOrganization,
  assertCustomPluginsAllowed,
}));
const findByPluginId = jest.fn<(id: string) => Promise<unknown>>();
jest.mock("@server/repositories/plugin-registry.repository", () => ({
  pluginRegistryRepository: { findByPluginId },
}));
const instanceRepo = {
  findByOrgAndPlugin: jest.fn<(...args: unknown[]) => Promise<unknown>>(),
  enablePlugin: jest.fn<(...args: unknown[]) => Promise<unknown>>(),
  updateConfig: jest.fn<(...args: unknown[]) => Promise<unknown>>(),
  updateAuthState: jest.fn<(...args: unknown[]) => Promise<unknown>>(),
};
jest.mock("@server/repositories/plugin-instance.repository", () => ({
  pluginInstanceRepository: instanceRepo,
}));
jest.mock("@server/services/store-connection-events", () => ({
  watchStoreConnection: jest.fn(async () => async () => undefined),
}));
jest.mock("@server/services/plugin-runner.service", () => ({
  getPluginRunnerService: () => ({ isRunning: () => false }),
}));
jest.mock("@server/services/plugin-cron.service", () => ({
  pluginCronService: { registerForInstance: jest.fn() },
}));
jest.mock("@server/lib/plugin-install-progress", () => ({
  createPluginInstallProgress: () => ({
    mark: jest.fn(),
    run: (_step: string, task: () => Promise<unknown>) => task(),
  }),
}));
jest.mock("@server/services/oauth.service", () => ({ oauthService: {} }));
jest.mock("@server/services/mcp-client-factory.service", () => ({ MCPClientFactory: {} }));
jest.mock("@server/services/plugin-tools.service", () => ({
  fetchToolsFromWorker: jest.fn(),
  fetchAndStoreTools: jest.fn(),
}));

import { t } from "@server/trpc/init";
import { getDefaultScopesForRole, hasRequiredScope } from "@server/types/scopes";
import * as git from "@server/routes/v1/git-connections/git-connections.handler";
import {
  configurePlugin,
  enablePlugin,
  getPlugin as getPluginProcedure,
  refreshMCPTools,
  restartPlugin,
  testConnection,
  validateAuth,
} from "@server/routes/v1/plugins/plugins.handler";

const ORG_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ORG_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

const router = t.router({
  gitSync: git.syncPlugin,
  gitInstall: git.installPlugin,
  enable: enablePlugin,
  get: getPluginProcedure,
  configure: configurePlugin,
  validateAuth,
  testConnection,
  refreshMCPTools,
  restart: restartPlugin,
});

function callerFor(role: "owner" | "admin" | "member" | "viewer" | "contributor" | "agent") {
  const scopes = getDefaultScopesForRole(role);
  const user = {
    id: "user-1",
    hasScope: (resource: string, action: string) => hasRequiredScope(resource, action, scopes),
    getRole: () => role,
    userOrganization: { organization: {} },
  };
  return router.createCaller({ user, organizationId: ORG_B, req: {} } as never);
}

beforeEach(() => {
  jest.clearAllMocks();
});

describe("plugin and git mutations require plugins:manage", () => {
  it.each(["viewer", "member", "contributor", "agent"] as const)("denies %s", async (role) => {
    const caller = callerFor(role);
    await expect(caller.gitSync({ pluginId: "row-1" })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(
      caller.gitInstall({ connectionId: ORG_A, repoFullName: "acme/plugin" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(caller.enable({ pluginId: "p" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(syncPlugin).not.toHaveBeenCalled();
    expect(installPluginFromRepo).not.toHaveBeenCalled();
  });

  it("allows an admin and scopes git sync to the caller's organization", async () => {
    syncPlugin.mockResolvedValue({ updated: false });
    await callerFor("admin").gitSync({ pluginId: "row-1" });
    expect(syncPlugin).toHaveBeenCalledWith("row-1", ORG_B);
  });

  it("rejects malformed repository names", async () => {
    await expect(
      callerFor("admin").gitInstall({ connectionId: ORG_A, repoFullName: "../../user" }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(installPluginFromRepo).not.toHaveBeenCalled();
  });
});

describe("plugins.get / plugins.enable visibility", () => {
  const otherOrgPlugin = {
    pluginId: "private-plugin",
    sourceType: "git",
    organizationId: ORG_A,
    manifest: {},
  };

  it("hides another organization's plugin", async () => {
    getPlugin.mockReturnValue(otherOrgPlugin);
    await expect(callerFor("member").get({ pluginId: "private-plugin" })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  it("refuses to enable another organization's git plugin", async () => {
    getPlugin.mockReturnValue(otherOrgPlugin);
    await expect(callerFor("admin").enable({ pluginId: "private-plugin" })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
  });
});

const privatePlugin = {
  pluginId: "private-plugin",
  sourceType: "custom",
  organizationId: ORG_A,
  manifest: {},
};

describe("plugin mutations that reach a worker respect visibility", () => {
  it("refuses to configure another organization's plugin", async () => {
    getPlugin.mockReturnValue(privatePlugin);
    await expect(
      callerFor("admin").configure({ pluginId: "private-plugin", configuration: {} }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(instanceRepo.enablePlugin).not.toHaveBeenCalled();
  });

  it("refuses to configure a custom plugin when custom plugins are disabled", async () => {
    getPlugin.mockReturnValue({ ...privatePlugin, organizationId: ORG_B });
    assertCustomPluginsAllowed.mockImplementationOnce(() => {
      throw new Error("Custom plugins are disabled on this server");
    });
    await expect(
      callerFor("admin").configure({ pluginId: "private-plugin", configuration: {} }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(instanceRepo.enablePlugin).not.toHaveBeenCalled();
  });

  it.each(["validateAuth", "testConnection", "refreshMCPTools", "restart"] as const)(
    "hides another organization's plugin from %s",
    async (procedure) => {
      getPlugin.mockReturnValue(privatePlugin);
      instanceRepo.findByOrgAndPlugin.mockResolvedValue({ enabled: true });
      const caller = callerFor("admin");
      const input = { pluginId: "private-plugin", authState: { methodId: "m", credentials: {} } };
      await expect(caller[procedure](input)).rejects.toMatchObject({ code: "NOT_FOUND" });
    },
  );
});

describe("plugin configuration values", () => {
  const corePlugin = {
    pluginId: "core-plugin",
    name: "Core",
    sourceType: "core",
    manifest: {
      configSchema: { baseUrl: { type: "string", label: "Base URL" } },
      network: { egress: [{ fromConfig: "baseUrl" }] },
    },
  };
  const wrapper = { encrypted: true, value: "enc:v3:x" };

  beforeEach(() => {
    getPlugin.mockReturnValue(corePlugin);
    findByPluginId.mockResolvedValue(null);
    instanceRepo.findByOrgAndPlugin.mockResolvedValue({ id: "instance-1", config: {} });
  });

  const expectNotSaved = () => {
    expect(instanceRepo.updateConfig).not.toHaveBeenCalled();
    expect(instanceRepo.enablePlugin).not.toHaveBeenCalled();
  };

  it("refuses client-supplied encrypted wrappers", async () => {
    const caller = callerFor("admin");
    const attempts = [
      () => caller.configure({ pluginId: "core-plugin", configuration: { note: wrapper } }),
      () => caller.enable({ pluginId: "core-plugin", configuration: { note: wrapper } }),
      () =>
        caller.validateAuth({
          pluginId: "core-plugin",
          authState: { methodId: "m", credentials: { apiKey: wrapper } },
        }),
    ];
    for (const attempt of attempts) {
      await expect(attempt()).rejects.toMatchObject({
        code: "BAD_REQUEST",
        message: "Invalid configuration value",
      });
    }
    expectNotSaved();
  });

  it("requires a public host name in settings that pick the plugin's host", async () => {
    await expect(
      callerFor("admin").configure({
        pluginId: "core-plugin",
        configuration: { baseUrl: "http://localhost:3001" },
      }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "Base URL must be a public host name (no IP address)",
    });
    expectNotSaved();
  });

  it("requires a public host name when enabling with settings", async () => {
    await expect(
      callerFor("admin").enable({
        pluginId: "core-plugin",
        configuration: { baseUrl: "http://localhost:3001" },
      }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "Base URL must be a public host name (no IP address)",
    });
    expectNotSaved();
  });

  it("keeps the stored MCP server list when configuring", async () => {
    const mcpServers = { local: [{ tools: [{ name: "create_refund" }] }] };
    instanceRepo.findByOrgAndPlugin.mockResolvedValue({
      id: "instance-1",
      config: { mcpServers },
    });

    await callerFor("admin").configure({
      pluginId: "core-plugin",
      configuration: { mcpServers: { local: [] }, someSetting: "x" },
    });

    expect(instanceRepo.updateConfig).toHaveBeenCalledWith("instance-1", {
      mcpServers,
      someSetting: "x",
    });
  });

  it("does not take an MCP server list from the client when enabling", async () => {
    instanceRepo.enablePlugin.mockResolvedValue({ id: "instance-1" });

    await callerFor("admin").enable({
      pluginId: "core-plugin",
      configuration: { mcpServers: { local: [] }, someSetting: "x" },
    });

    expect(instanceRepo.enablePlugin).toHaveBeenCalledWith(ORG_B, "core-plugin", {
      someSetting: "x",
    });
  });

  it("saves a public host name", async () => {
    await callerFor("admin").configure({
      pluginId: "core-plugin",
      configuration: { baseUrl: "https://crm.example.com" },
    });
    expect(instanceRepo.updateConfig).toHaveBeenCalledWith("instance-1", {
      baseUrl: "https://crm.example.com",
    });
  });
});
