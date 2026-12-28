import "reflect-metadata";
import { afterAll, beforeAll, describe, expect, it } from "@jest/globals";
import { AppDataSource } from "@server/database/data-source";
import { SsoConnection } from "@server/database/entities/sso-connection.entity";
import { SsoDomain } from "@server/database/entities/sso-domain.entity";
import { ApiKey } from "@server/entities/apikey.entity";
import { Organization } from "@server/entities/organization.entity";
import { User } from "@server/entities/user.entity";
import { UserOrganization } from "@server/entities/user-organization.entity";
import { AuthUser } from "@server/lib/auth/AuthUser";
import { authenticateApiKeyAuth } from "@server/lib/auth/middleware/apiKeyAuth";
import { apiTokensRouter } from "@server/routes/v1/api-tokens";
import { organizationsRouter } from "@server/routes/v1/organizations";
import { ssoService } from "@server/services/sso.service";
import { ApiTokenScope } from "@server/types/api-token-scopes";
import type { Context } from "@server/trpc/context";

describe("apiTokens", () => {
  const organizationId = "d1900000-0000-4000-8000-000000000001";
  const userId = "d1900000-0000-4000-8000-000000000002";
  let caller: ReturnType<typeof apiTokensRouter.createCaller>;

  beforeAll(async () => {
    if (!AppDataSource.isInitialized) await AppDataSource.initialize();
    await AppDataSource.getRepository(User).delete({ id: userId });
    await AppDataSource.getRepository(Organization).delete({ id: organizationId });
    await AppDataSource.getRepository(Organization).save(
      AppDataSource.getRepository(Organization).create({
        id: organizationId,
        name: "Token org",
        slug: "token-org-d19",
      }),
    );
    const user = await AppDataSource.getRepository(User).save(
      AppDataSource.getRepository(User).create({
        id: userId,
        email: "token-owner@example.com",
        password: "x",
        isActive: true,
        emailVerified: true,
      }),
    );
    const userOrganization = Object.assign(new UserOrganization(), {
      role: "owner",
      isActive: true,
    });
    caller = apiTokensRouter.createCaller({
      user: new AuthUser(user, "jwt", { organizationId, userOrganization }),
      organizationId,
      req: { headers: {} },
      res: {},
      ipAddress: "203.0.113.9",
      userAgent: "jest",
    } as unknown as Context);
  });

  afterAll(async () => {
    await AppDataSource.getRepository(Organization).delete({ id: organizationId });
    await AppDataSource.getRepository(User).delete({ id: userId });
  });

  it("expires in 90 days by default and shows the token's real prefix", async () => {
    const created = await caller.create({
      name: "default",
      scopes: [ApiTokenScope.CUSTOMERS_READ],
    });

    const defaultExpiry = Date.now() + 90 * 24 * 60 * 60 * 1000;
    expect(Math.abs(created.expiresAt!.getTime() - defaultExpiry)).toBeLessThan(60_000);

    const listed = (await caller.list()).find((token) => token.id === created.id);
    expect(listed?.maskedKey).toBe(`${created.token.slice(0, 8)}****`);
    const byId = await caller.getById({ id: created.id });
    expect(byId.maskedKey).toBe(`${created.token.slice(0, 8)}****`);
  });

  it("keeps an explicit expiry and records the creator", async () => {
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
    const created = await caller.create({ name: "explicit", scopes: [], expiresAt });
    expect(created.expiresAt).toEqual(expiresAt);

    const row = await AppDataSource.getRepository(ApiKey)
      .createQueryBuilder("key")
      .addSelect("key.createdByUserId")
      .where("key.id = :id", { id: created.id })
      .getOneOrFail();
    expect(row.createdByUserId).toBe(userId);
  });

  it("authenticates a new token and records its use without rewriting the row", async () => {
    const created = await caller.create({
      name: "used",
      scopes: [ApiTokenScope.CUSTOMERS_READ],
    });

    const authUser = await authenticateApiKeyAuth(`ApiKey ${created.token}`);

    expect(authUser?.apiKeyId).toBe(created.id);
    const row = await AppDataSource.getRepository(ApiKey).findOneByOrFail({ id: created.id });
    expect(row.lastUsedAt).toBeTruthy();
  });

  it("refuses scopes the caller does not hold, including *:*, on create and update", async () => {
    const delegate = await AppDataSource.getRepository(User).save(
      AppDataSource.getRepository(User).create({
        id: "d1900000-0000-4000-8000-000000000003",
        email: "token-delegate@example.com",
        password: "x",
        isActive: true,
        emailVerified: true,
      }),
    );
    const userOrganization = Object.assign(new UserOrganization(), {
      role: "member",
      isActive: true,
      permissions: ["api_keys:create", "api_keys:update"],
    });
    const delegated = apiTokensRouter.createCaller({
      user: new AuthUser(delegate, "jwt", { organizationId, userOrganization }),
      organizationId,
      req: { headers: {} },
      res: {},
      ipAddress: "203.0.113.9",
      userAgent: "jest",
    } as unknown as Context);

    await expect(delegated.create({ name: "wide", scopes: [ApiTokenScope.ALL] })).rejects.toThrow(
      /do not hold/,
    );
    await expect(
      delegated.create({ name: "settings", scopes: [ApiTokenScope.SETTINGS_WRITE] }),
    ).rejects.toThrow(/do not hold/);
    const ok = await delegated.create({ name: "held", scopes: [ApiTokenScope.CUSTOMERS_READ] });
    await expect(delegated.update({ id: ok.id, scopes: [ApiTokenScope.ALL] })).rejects.toThrow(
      /do not hold/,
    );
    await delegated.update({ id: ok.id, scopes: [ApiTokenScope.DOCUMENTS_WRITE] });

    // An owner holds *:* and may mint it.
    const full = await caller.create({ name: "full", scopes: [ApiTokenScope.ALL] });
    expect(full.scopes).toEqual([ApiTokenScope.ALL]);
  });

  describe("when a member can no longer create tokens", () => {
    const domain = "token-sso.test";
    const adminIds = [
      "d1900000-0000-4000-8000-000000000004",
      "d1900000-0000-4000-8000-000000000005",
    ];

    afterAll(async () => {
      await AppDataSource.getRepository(User).delete(adminIds);
    });

    async function adminWithToken(id: string, email: string) {
      await AppDataSource.getRepository(User).delete({ id });
      const admin = await AppDataSource.getRepository(User).save(
        AppDataSource.getRepository(User).create({
          id,
          email,
          password: "x",
          isActive: true,
          emailVerified: true,
        }),
      );
      const memberships = AppDataSource.getRepository(UserOrganization);
      const userOrganization = await memberships.save(
        memberships.create({ userId: id, organizationId, role: "admin", isActive: true }),
      );
      const { token } = await apiTokensRouter
        .createCaller({
          user: new AuthUser(admin, "jwt", { organizationId, userOrganization }),
          organizationId,
          req: { headers: {} },
          res: {},
          ipAddress: "203.0.113.9",
          userAgent: "jest",
        } as unknown as Context)
        .create({ name: "admin token", scopes: [ApiTokenScope.ALL] });
      expect(await authenticateApiKeyAuth(`ApiKey ${token}`)).toBeTruthy();
      return token;
    }

    function updateRole(userId: string, role: "admin" | "viewer") {
      const userOrganization = Object.assign(new UserOrganization(), {
        role: "owner",
        isActive: true,
      });
      const owner = Object.assign(new User(), {
        id: "d1900000-0000-4000-8000-000000000002",
        email: "token-owner@example.com",
      });
      return organizationsRouter
        .createCaller({
          user: new AuthUser(owner, "jwt", { organizationId, userOrganization }),
          organizationId,
          req: { headers: {} },
          res: {},
          ipAddress: "203.0.113.9",
          userAgent: "jest",
        } as unknown as Context)
        .updateMemberRole({ userId, role });
    }

    it("turns off their tokens when their role is lowered", async () => {
      const token = await adminWithToken(adminIds[0], "token-admin@example.com");

      await updateRole(adminIds[0], "admin");
      expect(await authenticateApiKeyAuth(`ApiKey ${token}`)).toBeTruthy();

      await updateRole(adminIds[0], "viewer");
      await expect(authenticateApiKeyAuth(`ApiKey ${token}`)).rejects.toThrow("Invalid API key");
    });

    it("turns off their tokens when single sign-on lowers their role", async () => {
      const email = `admin@${domain}`;
      const token = await adminWithToken(adminIds[1], email);
      const domains = AppDataSource.getRepository(SsoDomain);
      await domains.save(
        domains.create({
          organizationId,
          domain,
          verificationToken: "t",
          verifiedAt: new Date(),
        }),
      );
      const connections = AppDataSource.getRepository(SsoConnection);
      const connection = await connections.save(
        connections.create({
          organizationId,
          issuer: "https://idp.example",
          clientId: "client",
          clientSecret: "secret",
          defaultRole: "viewer",
          roleClaim: "groups",
          roleMapping: {},
          enabled: false,
        }),
      );

      // provision is the step of sign-in that applies the provider's role claim.
      const sso = ssoService as unknown as {
        provision(target: SsoConnection, claims: Record<string, unknown>): Promise<User>;
      };
      await sso.provision(connection, { sub: "s1", email, email_verified: true, groups: [] });

      await expect(authenticateApiKeyAuth(`ApiKey ${token}`)).rejects.toThrow("Invalid API key");
    });
  });
});
