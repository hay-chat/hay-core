import { describe, it, expect, jest } from "@jest/globals";

/** A repository name is "owner/repo"; neither part may be a dot segment. */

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
const installPluginFromRepo = jest.fn(async (_params: unknown) => ({ pluginId: "p" }));
jest.mock("@server/services/git-connection.service", () => ({
  gitConnectionService: { installPluginFromRepo },
}));

import { t } from "@server/trpc/init";
import { getDefaultScopesForRole, hasRequiredScope } from "@server/types/scopes";
import { installPlugin } from "@server/routes/v1/git-connections/git-connections.handler";

const scopes = getDefaultScopesForRole("admin");
const user = {
  id: "user-1",
  hasScope: (resource: string, action: string) => hasRequiredScope(resource, action, scopes),
  getRole: () => "admin",
  userOrganization: { organization: {} },
};
const caller = t
  .router({ install: installPlugin })
  .createCaller({ user, organizationId: "org-1", req: {} } as never);
const connectionId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

describe("git-connections repository name", () => {
  it.each(["../..", "a/..", "a/.", "./b", "../b"])("rejects %s", async (repoFullName) => {
    await expect(caller.install({ connectionId, repoFullName })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    expect(installPluginFromRepo).not.toHaveBeenCalled();
  });

  it.each(["owner/repo.js", "owner/.github", "a.b/..c"])("accepts %s", async (repoFullName) => {
    await expect(caller.install({ connectionId, repoFullName })).resolves.toMatchObject({
      success: true,
    });
  });
});
