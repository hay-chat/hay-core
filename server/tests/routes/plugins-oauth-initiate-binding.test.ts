import { describe, it, expect, jest, beforeEach } from "@jest/globals";

/**
 * Starting a plugin connect ties it to the browser of the signed-in user who
 * asked for it: the binding goes out as a cookie, never in the response body.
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
jest.mock("@server/services/plugin-manager.service", () => ({
  pluginManagerService: {},
  isPluginVisibleToOrganization: jest.fn(),
  assertCustomPluginsAllowed: jest.fn(),
}));
jest.mock("@server/repositories/plugin-registry.repository", () => ({
  pluginRegistryRepository: {},
}));
jest.mock("@server/repositories/plugin-instance.repository", () => ({
  pluginInstanceRepository: {},
}));
jest.mock("@server/services/store-connection-events", () => ({
  watchStoreConnection: jest.fn(),
}));
jest.mock("@server/services/plugin-ui.service", () => ({ pluginUIService: {} }));
jest.mock("@server/services/plugin-runner.service", () => ({
  getPluginRunnerService: jest.fn(),
}));
jest.mock("@server/services/plugin-cron.service", () => ({ pluginCronService: {} }));
jest.mock("@server/services/mcp-client-factory.service", () => ({ MCPClientFactory: {} }));
jest.mock("@server/services/plugin-tools.service", () => ({
  fetchToolsFromWorker: jest.fn(),
  fetchAndStoreTools: jest.fn(),
}));

const initiateOAuthService = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const setBindingCookie = jest.fn();
jest.mock("@server/services/oauth.service", () => ({
  oauthService: { initiateOAuth: initiateOAuthService, setBindingCookie },
}));

import { t } from "@server/trpc/init";
import { getDefaultScopesForRole, hasRequiredScope } from "@server/types/scopes";
import { initiateOAuth } from "@server/routes/v1/plugins/plugins.handler";

const ORG = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const router = t.router({ initiate: initiateOAuth });
const res = { marker: "response" };

function callerFor(role: "admin" | "member") {
  const scopes = getDefaultScopesForRole(role);
  const user = {
    id: "user-1",
    hasScope: (resource: string, action: string) => hasRequiredScope(resource, action, scopes),
    getRole: () => role,
    userOrganization: { organization: {} },
  };
  return router.createCaller({ user, organizationId: ORG, req: {}, res } as never);
}

beforeEach(() => {
  jest.clearAllMocks();
  initiateOAuthService.mockResolvedValue({
    authorizationUrl: "https://provider.example/authorize?state=state-1",
    state: "state-1",
    binding: "binding-1",
  });
});

describe("plugins.oauth.initiate", () => {
  it("sets the binding cookie on the caller's response and keeps it out of the body", async () => {
    const result = await callerFor("admin").initiate({ pluginId: "p" });

    expect(initiateOAuthService).toHaveBeenCalledWith("p", ORG, "user-1", undefined);
    expect(setBindingCookie).toHaveBeenCalledWith(res, "state-1", "binding-1");
    expect(result).toEqual({
      authorizationUrl: "https://provider.example/authorize?state=state-1",
      state: "state-1",
    });
    expect(JSON.stringify(result)).not.toContain("binding-1");
  });

  it("starts nothing, and sets no cookie, for a caller who cannot manage plugins", async () => {
    await expect(callerFor("member").initiate({ pluginId: "p" })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    expect(initiateOAuthService).not.toHaveBeenCalled();
    expect(setBindingCookie).not.toHaveBeenCalled();
  });
});
