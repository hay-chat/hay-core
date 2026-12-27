import { MigrationInterface, QueryRunner } from "typeorm";

/**
 * Trigram indexes for the public help center search (services/help-center/public-content.ts),
 * which matched `title ILIKE` and `left(content, 200000) ILIKE` against every article of the
 * site with no index. On 40,880 documents (19,950 public, 441 MB of text), searching a site of
 * 5,000 articles for a word few or none of them contain took 400-460 ms before and under 1 ms
 * with these indexes.
 *
 *   - Each index starts with `organization_id` (btree_gin), so a search only touches the index
 *     entries of its own organization, however common the word is elsewhere.
 *   - Both are partial: only published, public documents are ever on a help center.
 *   - The content expression must stay exactly `left(content, 200000)`, the expression the
 *     search uses (SEARCH_CONTENT_LENGTH). If that length changes, the index needs a new
 *     migration, or the search silently stops using it.
 *
 * Needs the `pg_trgm` (already used by the conversation search) and `btree_gin` extensions.
 * Both ship with PostgreSQL (contrib) and are "trusted": the database owner can create them
 * without being a superuser. On a managed database where that is not allowed, create them
 * first as an administrator: `CREATE EXTENSION IF NOT EXISTS pg_trgm; CREATE EXTENSION IF NOT
 * EXISTS btree_gin;`.
 *
 * Deploy note: `CREATE INDEX` blocks writes to `documents` (not reads) while it builds, and
 * TypeORM runs migrations in one transaction, so CONCURRENTLY is not possible here. The content
 * index took 36 s for 197 MB of public article text (about 5 MB a second). On a large table
 * create both by hand first, and this migration then skips them:
 *   CREATE INDEX CONCURRENTLY IF NOT EXISTS "idx_documents_public_title_trgm" ON "documents"
 *     USING gin ("organization_id", "title" gin_trgm_ops)
 *     WHERE "status" = 'published' AND "visibility" = 'public';
 *   CREATE INDEX CONCURRENTLY IF NOT EXISTS "idx_documents_public_content_trgm" ON "documents"
 *     USING gin ("organization_id", (left("content", 200000)) gin_trgm_ops)
 *     WHERE "status" = 'published' AND "visibility" = 'public';
 * (A CONCURRENTLY build that fails leaves an INVALID index behind: drop it and start again.)
 */
export class IndexHelpCenterSearch1795000900000 implements MigrationInterface {
  name = "IndexHelpCenterSearch1795000900000";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE EXTENSION IF NOT EXISTS pg_trgm`);
    await queryRunner.query(`CREATE EXTENSION IF NOT EXISTS btree_gin`);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "idx_documents_public_title_trgm" ON "documents"
        USING gin ("organization_id", "title" gin_trgm_ops)
        WHERE "status" = 'published' AND "visibility" = 'public'
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "idx_documents_public_content_trgm" ON "documents"
        USING gin ("organization_id", (left("content", 200000)) gin_trgm_ops)
        WHERE "status" = 'published' AND "visibility" = 'public'
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS "idx_documents_public_content_trgm"`);
    await queryRunner.query(`DROP INDEX IF EXISTS "idx_documents_public_title_trgm"`);
    // pg_trgm and btree_gin stay installed: other objects may use them, and they are harmless.
  }
}
