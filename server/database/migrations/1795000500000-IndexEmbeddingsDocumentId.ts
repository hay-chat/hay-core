import { MigrationInterface, QueryRunner } from "typeorm";

/**
 * `embeddings.document_id` references `documents(id) ON DELETE CASCADE` but had no index, so every
 * deleted document made Postgres scan the whole embeddings table (every tenant's rows) to find
 * the embeddings to cascade to. Deleting an organization deletes all its documents in one
 * statement: measured on a 100k-row embeddings table, 2,000 documents took 24.6 s without this
 * index and 26 ms with it. In production that statement ran past the statement timeout and the
 * organization deletion failed ("canceling statement due to statement timeout").
 *
 * Deploy note: `CREATE INDEX` blocks writes to `embeddings` while it builds (TypeORM runs
 * migrations in one transaction, so CONCURRENTLY is not possible here). On a large table create
 * it by hand first with
 *   CREATE INDEX CONCURRENTLY IF NOT EXISTS "embeddings_document_id_idx" ON "embeddings" ("document_id");
 * and this migration then skips it.
 */
export class IndexEmbeddingsDocumentId1795000500000 implements MigrationInterface {
  name = "IndexEmbeddingsDocumentId1795000500000";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "embeddings_document_id_idx" ON "embeddings" ("document_id")`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS "embeddings_document_id_idx"`);
  }
}
