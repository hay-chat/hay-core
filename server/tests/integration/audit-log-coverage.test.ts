import "reflect-metadata";
import { describe, it, expect, beforeAll, afterAll } from "@jest/globals";
import { AppDataSource } from "../../database/data-source";
import { Organization } from "../../entities/organization.entity";
import { User } from "../../entities/user.entity";
import { AuditLog } from "../../entities/audit-log.entity";
import { Customer } from "../../database/entities/customer.entity";
import { apiTokensRouter } from "../../routes/v1/api-tokens";
import { customersRouter } from "../../routes/v1/customers";
import { playbooksRouter } from "../../routes/v1/playbooks";
import { assistantRouter } from "../../routes/v1/organizations/assistant";
import { auditLogsRouter } from "../../routes/v1/audit-logs";
import { organizationsRouter } from "../../routes/v1/organizations";
import { ApiTokenScope } from "../../types/api-token-scopes";
import { auditLogService } from "../../services/audit-log.service";
import { organizationService } from "../../services/organization.service";
import type { Context } from "../../trpc/context";
import { purgeAuditLogs } from "../helpers/audit-logs";

/** DB-backed: the audit rows API key and organization lifecycle events must leave. */
describe("audit log coverage", () => {
  const orgId = "a0d17000-0000-4000-8000-000000000002";
  const userId = "a0d17000-0000-4000-8000-0000000000bb";
  const ctx = {
    user: { id: userId, hasScope: () => true, getRole: () => "owner" },
    organizationId: orgId,
    ipAddress: "198.51.100.2",
    userAgent: "jest",
    req: { headers: {} },
    res: {},
  } as unknown as Context;
  const actions = async () =>
    (
      await AppDataSource.getRepository(AuditLog).find({
        where: { originalOrganizationId: orgId },
        order: { createdAt: "ASC" },
      })
    ).map((log) => log.action);

  beforeAll(async () => {
    if (!AppDataSource.isInitialized) await AppDataSource.initialize();
    await AppDataSource.runMigrations();
    const users = AppDataSource.getRepository(User);
    if (!(await users.findOne({ where: { id: userId } }))) {
      await users.save(
        users.create({ id: userId, email: "audit-coverage@example.com", password: "x" }),
      );
    }
    const orgs = AppDataSource.getRepository(Organization);
    if (!(await orgs.findOne({ where: { id: orgId } }))) {
      await orgs.save(orgs.create({ id: orgId, name: "Coverage Org", slug: "audit-coverage-org" }));
    }
  });

  afterAll(async () => {
    await purgeAuditLogs("original_organization_id = $1", [orgId]);
    await AppDataSource.getRepository(Organization).delete({ id: orgId });
    await AppDataSource.getRepository(User).delete({ id: userId });
    if (AppDataSource.isInitialized) await AppDataSource.destroy();
  });

  it("records API key creation, revocation and deletion without the secret", async () => {
    const caller = apiTokensRouter.createCaller(ctx);
    const created = await caller.create({
      name: "CI key",
      scopes: [ApiTokenScope.CONVERSATIONS_READ],
    });
    await caller.revoke({ id: created.id });
    await caller.delete({ id: created.id });

    expect(await actions()).toEqual(["apikey.create", "apikey.revoke", "apikey.revoke"]);
    const rows = await AppDataSource.getRepository(AuditLog).find({
      where: { originalOrganizationId: orgId },
    });
    expect(rows.every((row) => row.userId === userId && row.ipAddress === "198.51.100.2")).toBe(
      true,
    );
    expect(JSON.stringify(rows)).not.toContain(created.token);
  });

  it("attributes an API token's action to the key, not to a user", async () => {
    const apiKeyId = "a0d17000-0000-4000-8000-0000000000cc";
    const customers = AppDataSource.getRepository(Customer);
    const customer = await customers.save(
      customers.create({ organization_id: orgId, external_id: "audit-coverage-customer" }),
    );
    const apiKeyCtx = {
      ...ctx,
      user: { ...ctx.user, id: `api-token-${apiKeyId}`, authMethod: "apikey", apiKeyId },
    } as unknown as Context;

    await customersRouter.createCaller(apiKeyCtx).delete({ id: customer.id });

    const row = await AppDataSource.getRepository(AuditLog)
      .createQueryBuilder("log")
      .addSelect(["log.actorType", "log.apiKeyId"])
      .where("log.original_organization_id = :orgId AND log.action = 'customer.delete'", { orgId })
      .getOneOrFail();
    expect(row.userId).toBeNull();
    expect(row.actorType).toBe("apikey");
    expect(row.apiKeyId).toBe(apiKeyId);
  });

  it("does not let caller metadata claim a different actor", async () => {
    const row = await auditLogService.log({
      userId,
      organizationId: orgId,
      action: "profile.update",
      metadata: { actorType: "system", apiKeyId: "a0d17000-0000-4000-8000-0000000000dd" },
    });
    const stored = await AppDataSource.getRepository(AuditLog)
      .createQueryBuilder("log")
      .addSelect(["log.actorType", "log.apiKeyId"])
      .where("log.id = :id", { id: row.id })
      .getOneOrFail();
    expect(stored.actorType).toBe("user");
    expect(stored.apiKeyId).toBeNull();
  });

  it("records playbook, assistant, API key and export changes without their content", async () => {
    const authedCaller = <R>(router: { createCaller: (c: Context) => R }) =>
      router.createCaller(ctx);
    const playbooks = authedCaller(playbooksRouter);
    const playbook = await playbooks.create({ title: "Refunds", trigger: "refund" });
    await playbooks.update({ id: playbook.id, data: { title: "Refunds v2" } });
    await playbooks.delete({ id: playbook.id });

    await authedCaller(assistantRouter).update({ tone: "A very private tone" });

    const tokens = authedCaller(apiTokensRouter);
    const token = await tokens.create({ name: "CI", scopes: [ApiTokenScope.CONVERSATIONS_READ] });
    await tokens.update({ id: token.id, name: "CI renamed" });

    await authedCaller(auditLogsRouter).export({ format: "json" });

    const trail = await actions();
    expect(trail).toEqual(
      expect.arrayContaining([
        "playbook.create",
        "playbook.update",
        "playbook.delete",
        "assistant.update",
        "apikey.update",
        "audit_log.export",
      ]),
    );
    const rows = await AppDataSource.getRepository(AuditLog).find({
      where: { originalOrganizationId: orgId },
    });
    expect(JSON.stringify(rows)).not.toContain("A very private tone");
  });

  it("records AI and security setting changes without the provider key", async () => {
    const organizations = organizationsRouter.createCaller(ctx);
    const rows = async () =>
      AppDataSource.getRepository(AuditLog).find({
        where: { originalOrganizationId: orgId, action: "security.setting.change" },
      });
    const apiKey = "sk-audit-coverage-secret";

    await organizations.updateAiRegion({ region: "default" });
    await organizations.updateAiDisclosure({ label: "Bot" });
    await organizations.updateConversationCloseTimes({ closeMinutes: { web: 60 } });
    await organizations.updateMediaSettings({ caseEmail: "cases@example.com" });
    await organizations.updateSettings({ testModeDefault: true });
    await organizations.updateLlmConfig({
      chat: {
        provider: "openai-compatible",
        vendor: "openai",
        apiKey,
        tiers: { easy: "e", medium: "m", hard: "h" },
      },
      embedding: { model: "text-embedding-3-small" },
    });

    const trail = await rows();
    expect(trail).toHaveLength(6);
    const stored = JSON.stringify(trail);
    expect(stored).not.toContain(apiKey);
    expect(stored).not.toContain("apiKeyEncrypted");
    expect(stored).not.toContain("cases@example.com");
  });

  it("records the organization's deletion and keeps the trail afterwards", async () => {
    const organization = await AppDataSource.getRepository(Organization).findOneByOrFail({
      id: orgId,
    });
    await organizationService.deleteWithData(organization, { userId, source: "owner" });

    const trail = await actions();
    expect(trail).toContain("apikey.create");
    expect(trail[trail.length - 1]).toBe("organization.delete");
  });
});
