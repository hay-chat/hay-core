import { describe, expect, it, jest } from "@jest/globals";
import { AuthUser } from "@server/lib/auth/AuthUser";
import { apiTokensRouter } from "@server/routes/v1/api-tokens";
import { organizationExportRouter } from "@server/routes/v1/organization-export";
import { organizationsRouter } from "@server/routes/v1/organizations";
import { gitConnectionsRouter } from "@server/routes/v1/git-connections";
import { customerPrivacyRouter } from "@server/routes/v1/customer-privacy";
import { mfaService } from "@server/services/mfa.service";
import type { Context } from "@server/trpc/context";
import type { User } from "@server/entities/user.entity";

const organizationId = "d1900000-0000-4000-8000-0000000000a1";

function contextFor(user: AuthUser): Context {
  return {
    user,
    organizationId,
    req: { headers: {} },
    res: {},
    ipAddress: "203.0.113.9",
    userAgent: "jest",
  } as unknown as Context;
}

const apiKeyUser = new AuthUser(
  {
    id: "api-token-d1900000-0000-4000-8000-0000000000b1",
    email: "t@example.com",
    isActive: true,
  } as User,
  "apikey",
  { organizationId, scopes: [{ resource: "*", actions: ["*"] }] },
);

describe("API-token callers on sensitive procedures", () => {
  const forbidden = /signed-in user/;

  it("are refused", async () => {
    const ctx = contextFor(apiKeyUser);
    await expect(organizationExportRouter.createCaller(ctx).downloadLink()).rejects.toThrow(
      forbidden,
    );
    const orgs = organizationsRouter.createCaller(ctx);
    await expect(orgs.updateLlmConfig({} as never)).rejects.toThrow(forbidden);
    await expect(orgs.updateAiRegion({ region: "global" } as never)).rejects.toThrow(forbidden);
    const git = gitConnectionsRouter.createCaller(ctx);
    await expect(git.completeInstallation({ installationId: "1" })).rejects.toThrow(forbidden);
    await expect(git.installPlugin({} as never)).rejects.toThrow(forbidden);
    await expect(git.syncPlugin({ pluginId: "x" } as never)).rejects.toThrow(forbidden);
    await expect(
      customerPrivacyRouter
        .createCaller(ctx)
        .requestDeletion({ identifier: { type: "email", value: "a@b.co" } } as never),
    ).rejects.toThrow(forbidden);
  });
});

describe("api token update step-up", () => {
  it("is refused when the step-up check fails", async () => {
    const owner = Object.assign({ hasScope: () => true });
    const user = new AuthUser({ id: "u1", email: "o@example.com", isActive: true } as User, "jwt", {
      organizationId,
      userOrganization: owner as never,
    });
    const spy = jest
      .spyOn(mfaService, "assertStepUp")
      .mockRejectedValue(new Error("Confirm your two-factor code to continue"));
    await expect(
      apiTokensRouter
        .createCaller(contextFor(user))
        .update({ id: "d1900000-0000-4000-8000-0000000000c1", name: "x" }),
    ).rejects.toThrow(/two-factor/);
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });
});
