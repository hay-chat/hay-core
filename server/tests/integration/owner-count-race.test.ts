import "reflect-metadata";
import { describe, it, expect, beforeAll, beforeEach, afterAll } from "@jest/globals";
import * as crypto from "crypto";
import { AppDataSource } from "../../database/data-source";
import { Organization } from "../../entities/organization.entity";
import { User } from "../../entities/user.entity";
import { UserOrganization } from "../../entities/user-organization.entity";
import { organizationsRouter } from "../../routes/v1/organizations";
import type { Context } from "../../trpc/context";
import { purgeAuditLogs } from "../helpers/audit-logs";

/** DB-backed: two owner changes at once must not leave an organization without an owner. */
describe("last owner under concurrent changes", () => {
  const orgId = crypto.randomUUID();
  const [first, second] = [crypto.randomUUID(), crypto.randomUUID()];
  const callerAs = (id: string) =>
    organizationsRouter.createCaller({
      user: { id, hasScope: () => true, getRole: () => "owner" },
      organizationId: orgId,
      req: { headers: {} },
      res: {},
    } as unknown as Context);
  const activeOwners = () =>
    AppDataSource.getRepository(UserOrganization).count({
      where: { organizationId: orgId, role: "owner", isActive: true },
    });

  beforeAll(async () => {
    if (!AppDataSource.isInitialized) await AppDataSource.initialize();
    await AppDataSource.runMigrations();
    const orgs = AppDataSource.getRepository(Organization);
    await orgs.save(orgs.create({ id: orgId, name: "Owners Org", slug: `owners-${orgId}` }));
    const users = AppDataSource.getRepository(User);
    for (const id of [first, second]) {
      await users.save(users.create({ id, email: `owner-race-${id}@example.com`, password: "x" }));
    }
  });

  beforeEach(async () => {
    const memberships = AppDataSource.getRepository(UserOrganization);
    await memberships.delete({ organizationId: orgId });
    for (const userId of [first, second]) {
      await memberships.save(
        memberships.create({ userId, organizationId: orgId, role: "owner", isActive: true }),
      );
    }
  });

  afterAll(async () => {
    await purgeAuditLogs("original_organization_id = $1", [orgId]);
    await AppDataSource.getRepository(UserOrganization).delete({ organizationId: orgId });
    await AppDataSource.getRepository(Organization).delete({ id: orgId });
    for (const id of [first, second]) await AppDataSource.getRepository(User).delete({ id });
    if (AppDataSource.isInitialized) await AppDataSource.destroy();
  });

  it.each([
    [
      "demotion",
      (by: string, userId: string) => callerAs(by).updateMemberRole({ userId, role: "admin" }),
      "Cannot demote the last owner",
    ],
    [
      "removal",
      (by: string, userId: string) => callerAs(by).removeMember({ userId }),
      "Cannot remove the last owner",
    ],
  ])("a %s waits for the change in progress and re-counts", async (_name, change, message) => {
    const holder = AppDataSource.createQueryRunner();
    await holder.connect();
    await holder.startTransaction();
    let settled = false;
    let outcome: Promise<unknown>;
    try {
      // Another change in progress: it holds the owner rows and takes `first` out.
      await holder.query(
        `SELECT id FROM user_organizations WHERE organization_id = $1 AND role = 'owner' FOR UPDATE`,
        [orgId],
      );
      await holder.query(
        `UPDATE user_organizations SET role = 'admin' WHERE organization_id = $1 AND user_id = $2`,
        [orgId, first],
      );
      outcome = change(first, second).then(
        () => "changed",
        (error: Error) => error.message,
      );
      void outcome.then(() => (settled = true));
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(settled).toBe(false);
      await holder.commitTransaction();
    } finally {
      if (holder.isTransactionActive) await holder.rollbackTransaction();
      await holder.release();
    }
    await expect(outcome).resolves.toContain(message);
    expect(await activeOwners()).toBe(1);
  });
});
