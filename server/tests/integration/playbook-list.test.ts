import "reflect-metadata";
import { describe, it, expect, beforeAll, afterAll } from "@jest/globals";
import { AppDataSource } from "../../database/data-source";
import { Organization } from "../../entities/organization.entity";
import { Playbook, PlaybookStatus } from "../../database/entities/playbook.entity";
import { playbookRepository } from "../../repositories/playbook.repository";
import { playbookListInputSchema } from "../../types/entity-list-inputs";

describe("playbook list", () => {
  const orgId = "d7710000-0000-4000-8000-000000000001";
  const otherOrgId = "d7710000-0000-4000-8000-000000000002";

  const list = (input: unknown = undefined) =>
    playbookRepository.list(orgId, playbookListInputSchema.parse(input));
  const titles = async (input?: unknown) => (await list(input)).items.map((p) => p.title);

  beforeAll(async () => {
    if (!AppDataSource.isInitialized) await AppDataSource.initialize();
    await AppDataSource.runMigrations();
    const orgs = AppDataSource.getRepository(Organization);
    for (const [id, slug] of [
      [orgId, "playbook-list-org"],
      [otherOrgId, "playbook-list-other"],
    ]) {
      if (!(await orgs.findOne({ where: { id } }))) {
        await orgs.save(orgs.create({ id, name: slug, slug }));
      }
    }

    const playbooks = AppDataSource.getRepository(Playbook);
    await playbooks.delete({ organization_id: orgId });
    const rows: [string, string, string | null, PlaybookStatus, string][] = [
      ["Refunds", "refund request", "Money back", PlaybookStatus.ACTIVE, orgId],
      ["Damaged item", "broken on arrival", "Replace or refund", PlaybookStatus.ACTIVE, orgId],
      ["Order status", "where is my order", null, PlaybookStatus.DRAFT, orgId],
      ["100% cotton care", "washing", null, PlaybookStatus.ARCHIVED, orgId],
      ["Refunds elsewhere", "refund", null, PlaybookStatus.ACTIVE, otherOrgId],
    ];
    for (const [index, [title, trigger, description, status, organization_id]] of rows.entries()) {
      await playbooks.save(
        playbooks.create({
          title,
          trigger,
          description,
          status,
          organization_id,
          created_at: new Date(Date.UTC(2026, 0, 1 + index)),
        }),
      );
    }
  });

  afterAll(async () => {
    await AppDataSource.getRepository(Playbook).delete({ organization_id: orgId });
    await AppDataSource.getRepository(Playbook).delete({ organization_id: otherOrgId });
    await AppDataSource.getRepository(Organization).delete([orgId, otherOrgId]);
    if (AppDataSource.isInitialized) await AppDataSource.destroy();
  });

  it("returns the organization's playbooks newest first, with pagination metadata", async () => {
    const result = await list();

    expect(result.items.map((p) => p.title)).toEqual([
      "100% cotton care",
      "Order status",
      "Damaged item",
      "Refunds",
    ]);
    expect(result.pagination).toEqual({
      page: 1,
      limit: 20,
      total: 4,
      totalPages: 1,
      hasNext: false,
      hasPrev: false,
    });
  });

  it("pages through the list without repeating or dropping a row", async () => {
    const first = await list({ pagination: { page: 1, limit: 3 } });
    const second = await list({ pagination: { page: 2, limit: 3 } });

    expect(first.items).toHaveLength(3);
    expect(first.pagination).toMatchObject({ total: 4, totalPages: 2, hasNext: true });
    expect(second.items.map((p) => p.title)).toEqual(["Refunds"]);
    expect(second.pagination).toMatchObject({ hasNext: false, hasPrev: true });
  });

  it("filters by status", async () => {
    expect(await titles({ filters: { status: "active" } })).toEqual(["Damaged item", "Refunds"]);
    expect(await titles({ filters: { status: "archived" } })).toEqual(["100% cotton care"]);
  });

  it("searches title, trigger and description, ignoring case", async () => {
    expect(await titles({ search: { query: "REFUND" } })).toEqual(["Damaged item", "Refunds"]);
    expect(await titles({ search: { query: "where is" } })).toEqual(["Order status"]);
  });

  it("searches only the fields the client names", async () => {
    expect(await titles({ search: { query: "refund", searchFields: ["title"] } })).toEqual([
      "Refunds",
    ]);
  });

  it("treats LIKE wildcards in the search text as plain characters", async () => {
    expect(await titles({ search: { query: "100%" } })).toEqual(["100% cotton care"]);
    expect(await titles({ search: { query: "%" } })).toEqual(["100% cotton care"]);
  });

  it("sorts by the requested column", async () => {
    expect(await titles({ sorting: { orderBy: "title", orderDirection: "asc" } })).toEqual([
      "100% cotton care",
      "Damaged item",
      "Order status",
      "Refunds",
    ]);
  });

  it("combines search and a status filter", async () => {
    expect(await titles({ search: { query: "refund" }, filters: { status: "draft" } })).toEqual([]);
  });

  it("counts playbooks per status for the organization only", async () => {
    expect(await playbookRepository.countByStatus(orgId)).toEqual({
      draft: 1,
      active: 2,
      archived: 1,
    });
  });
});
