import { MigrationInterface, QueryRunner } from "typeorm";

/**
 * document_sources had no foreign key to organizations, so deleting an organization left its
 * sources behind. The sync dispatcher kept re-queuing the enabled ones every minute and every
 * insert into `jobs` failed its organization FK (seen 2026-12-05, once Help Score audit
 * workspaces started being deleted). Drop the rows already orphaned (their organization is
 * gone, and their documents went with it by cascade), then cascade from now on.
 */
export class DocumentSourcesOrganizationFk1795000400000 implements MigrationInterface {
  name = "DocumentSourcesOrganizationFk1795000400000";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DELETE FROM "document_sources" s
      WHERE NOT EXISTS (SELECT 1 FROM "organizations" o WHERE o."id" = s."organization_id");
    `);
    await queryRunner.query(`
      ALTER TABLE "document_sources"
        DROP CONSTRAINT IF EXISTS "fk_document_sources_organization",
        ADD CONSTRAINT "fk_document_sources_organization"
          FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE;
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "document_sources" DROP CONSTRAINT IF EXISTS "fk_document_sources_organization";
    `);
  }
}
