import "reflect-metadata";
import { randomUUID } from "crypto";
import { describe, it, expect, beforeAll, beforeEach, afterAll } from "@jest/globals";
import { AppDataSource } from "../../database/data-source";
import { DocumentSource } from "../../entities/document-source.entity";
import { documentSourceRepository } from "../../repositories/document-source.repository";
import { copyWebsite } from "../../services/website-copy.service";

describe("copying a website between organizations", () => {
  const from = randomUUID();
  let to: string;
  let sourceId: string;
  const syncedAt = new Date("2026-12-01T10:00:00Z");
  const vector = `[${Array.from({ length: 1536 }, (_, i) => (i === 0 ? 1 : 0)).join(",")}]`;

  async function addOrg(id: string) {
    await AppDataSource.query(
      `INSERT INTO organizations (id, name, slug) VALUES ($1, 'copy', $2)`,
      [id, `copy-${id}`],
    );
    return id;
  }

  async function addPage(n: number, fields: { status?: string; excluded?: boolean } = {}) {
    const [{ id }] = await AppDataSource.query(
      `INSERT INTO documents (organization_id, document_source_id, external_id, source_url, title,
         content, status, import_method, excluded_from_sync)
       VALUES ($1, $2, $3, $3, $4, 'text', $5, 'plugin', $6) RETURNING id`,
      [
        from,
        sourceId,
        `https://docs.test/guide/${n}`,
        `Page ${n}`,
        fields.status ?? "published",
        fields.excluded ?? false,
      ],
    );
    await AppDataSource.query(
      `INSERT INTO embeddings (organization_id, document_id, page_content, metadata, embedding)
       SELECT $1, $2, 'chunk ' || i, $3::jsonb, $4::vector FROM generate_series(1, 2) i`,
      [from, id, JSON.stringify({ documentId: id, documentSourceId: sourceId, chunk: 1 }), vector],
    );
  }

  const copy = (wholeSite?: boolean) =>
    copyWebsite({ fromOrganizationId: from, sourceId, toOrganizationId: to, wholeSite });

  beforeAll(async () => {
    if (!AppDataSource.isInitialized) await AppDataSource.initialize();
    await AppDataSource.runMigrations();
    await addOrg(from);
  });

  beforeEach(async () => {
    to = await addOrg(randomUUID());
    await AppDataSource.query(`DELETE FROM documents WHERE organization_id = $1`, [from]);
    const source = await documentSourceRepository.create({
      organizationId: from,
      pluginId: "core:website",
      sourceType: "website",
      displayName: "docs.test/guide",
      externalRootId: "https://docs.test",
      externalRootLabel: "docs.test",
      config: { url: "https://docs.test", pathPrefix: "/guide", maxPages: 300 },
      enabled: false,
      lastSyncedAt: syncedAt,
    });
    sourceId = source.id;
  });

  afterAll(async () => {
    await AppDataSource.query(`DELETE FROM organizations WHERE slug LIKE 'copy-%'`);
    await AppDataSource.destroy();
  });

  it("copies every published page with its embeddings and leaves the original alone", async () => {
    for (let n = 1; n <= 23; n++) await addPage(n); // more than two batches
    await addPage(90, { status: "archived" });
    await addPage(91, { excluded: true });

    const result = await copy();
    expect(result!.pages).toBe(23);
    await result!.done;

    const source = await documentSourceRepository.findById(result!.source.id, to);
    expect(source).toMatchObject({
      displayName: "docs.test/guide",
      enabled: true,
      config: { url: "https://docs.test", pathPrefix: "/guide" },
      syncIntervalMs: 24 * 60 * 60 * 1000,
      lastSyncStatus: "success",
      lastSyncedAt: syncedAt,
    });
    expect(source!.config).not.toHaveProperty("maxPages");

    // Every copied chunk points at the copied document and source, not the original's.
    const [counts] = await AppDataSource.query(
      `SELECT count(DISTINCT d.id)::int AS pages, count(e.id)::int AS chunks,
         bool_and(e.organization_id = d.organization_id AND d.document_source_id = $2
           AND e.metadata->>'documentId' = d.id::text
           AND e.metadata->>'documentSourceId' = $2::text
           AND e.metadata->>'chunk' = '1' AND e.embedding IS NOT NULL) AS linked
       FROM documents d JOIN embeddings e ON e.document_id = d.id WHERE d.organization_id = $1`,
      [to, source!.id],
    );
    expect(counts).toEqual({ pages: 23, chunks: 46, linked: true });

    const [{ n }] = await AppDataSource.query(
      `SELECT count(*)::int AS n FROM documents WHERE organization_id = $1`,
      [from],
    );
    expect(n).toBe(25);
  });

  it("is still there after the original organization's copy is deleted", async () => {
    await addPage(1);
    await (await copy())!.done;
    await AppDataSource.query(`DELETE FROM document_sources WHERE id = $1`, [sourceId]);
    await AppDataSource.query(`DELETE FROM documents WHERE organization_id = $1`, [from]);

    const [{ n }] = await AppDataSource.query(
      `SELECT count(*)::int AS n FROM embeddings WHERE organization_id = $1`,
      [to],
    );
    expect(n).toBe(2);
  });

  it("can widen the copy to the whole site", async () => {
    await addPage(1);
    const result = await copy(true);
    await result!.done;
    expect(result!.source.config).toEqual({ url: "https://docs.test" });
    expect(result!.source.displayName).toBe("docs.test");
  });

  it("does nothing the second time", async () => {
    await addPage(1);
    const first = await copy();
    await first!.done;
    const second = await copy();
    expect(second).toMatchObject({ source: { id: first!.source.id }, pages: 0 });
  });

  it("finds nothing to copy from an empty website or another organization's source", async () => {
    expect(await copy()).toBeNull();
    await addPage(1);
    expect(
      await copyWebsite({
        fromOrganizationId: await addOrg(randomUUID()),
        sourceId,
        toOrganizationId: to,
      }),
    ).toBeNull();
  });

  it("leaves a copy that fails to a normal crawl", async () => {
    await addPage(1);
    await addPage(2);
    await AppDataSource.query(
      `CREATE OR REPLACE FUNCTION copy_test_fail() RETURNS trigger AS
       $$ BEGIN RAISE EXCEPTION 'disk full'; END $$ LANGUAGE plpgsql`,
    );
    await AppDataSource.query(
      `CREATE TRIGGER copy_test_fail BEFORE INSERT ON embeddings
       FOR EACH ROW WHEN (NEW.organization_id = '${to}') EXECUTE FUNCTION copy_test_fail()`,
    );
    let copied: DocumentSource;
    try {
      const result = await copy();
      await result!.done;
      copied = result!.source;
    } finally {
      await AppDataSource.query(`DROP TRIGGER copy_test_fail ON embeddings`);
      await AppDataSource.query(`DROP FUNCTION copy_test_fail`);
    }

    expect(await documentSourceRepository.findById(copied.id, to)).toMatchObject({
      lastSyncStatus: "partial",
    });
    expect((await documentSourceRepository.findDueForSync()).map((s) => s.id)).toContain(copied.id);
  });
});
