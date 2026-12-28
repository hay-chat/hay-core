import "reflect-metadata";
import { describe, it, expect, beforeAll, afterAll } from "@jest/globals";
import * as crypto from "crypto";
import { AppDataSource } from "../../database/data-source";
import { Organization } from "../../entities/organization.entity";
import { organizationService } from "../../services/organization.service";
import { assistantRouter } from "../../routes/v1/organizations/assistant";
import type { Context } from "../../trpc/context";
import { purgeAuditLogs } from "../helpers/audit-logs";

/** DB-backed: writing one setting leaves the others as the database has them. */
describe("organization settings patch", () => {
  const orgId = crypto.randomUUID();
  const settings = async () =>
    (await AppDataSource.getRepository(Organization).findOneByOrFail({ id: orgId })).settings;

  beforeAll(async () => {
    if (!AppDataSource.isInitialized) await AppDataSource.initialize();
    await AppDataSource.runMigrations();
    const orgs = AppDataSource.getRepository(Organization);
    await orgs.save(orgs.create({ id: orgId, name: "Patch Org", slug: `patch-${orgId}` }));
  });

  afterAll(async () => {
    await purgeAuditLogs("original_organization_id = $1", [orgId]);
    await AppDataSource.getRepository(Organization).delete({ id: orgId });
    if (AppDataSource.isInitialized) await AppDataSource.destroy();
  });

  it("merges the given keys and keeps the rest", async () => {
    await AppDataSource.query(
      `UPDATE organizations SET settings = '{"mfaRequired": true}'::jsonb WHERE id = $1`,
      [orgId],
    );
    await organizationService.patchSettings(orgId, { assistantAvatarPreset: "sparkle" });
    await organizationService.patchSettings(orgId, { retentionDays: null, aiRegion: undefined });
    expect(await settings()).toEqual({
      mfaRequired: true,
      assistantAvatarPreset: "sparkle",
      retentionDays: null,
    });
  });

  it("starts from an empty object when there are no settings", async () => {
    await AppDataSource.query(`UPDATE organizations SET settings = NULL WHERE id = $1`, [orgId]);
    await organizationService.patchSettings(orgId, { testModeDefault: true });
    expect(await settings()).toEqual({ testModeDefault: true });
  });

  it("saves an assistant icon sent on its own", async () => {
    const caller = assistantRouter.createCaller({
      user: { id: crypto.randomUUID(), hasScope: () => true, getRole: () => "owner" },
      organizationId: orgId,
      req: { headers: {} },
      res: {},
    } as unknown as Context);
    await expect(caller.update({ avatarPreset: "sparkle" })).resolves.toMatchObject({
      avatarPreset: "sparkle",
    });
    expect(await settings()).toMatchObject({ testModeDefault: true });
  });
});
