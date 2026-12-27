import { MigrationInterface, QueryRunner } from "typeorm";

/**
 * Remembers help center addresses that were given up, so another organization cannot take one
 * straight away and receive the visitors who still follow links to it. The application refuses
 * such a claim for 90 days (HelpCenterService.checkSubdomain); the organization that had the
 * address can take it back at any time.
 *
 * The rows are kept by a trigger on `help_centers`, not by the application, because an address
 * is also released when its organization is deleted and the help center goes by cascade:
 *   - the address a help center leaves (changed or deleted) is recorded with its organization;
 *   - the address a help center takes is no longer "released", so its row is removed.
 * `organization_id` has no foreign key on purpose: the row must outlive the organization.
 *
 * Addresses released before this migration are not known and are not held back.
 */
export class CreateHelpCenterReleasedSubdomains1795000800000 implements MigrationInterface {
  name = "CreateHelpCenterReleasedSubdomains1795000800000";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "help_center_released_subdomains" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        "created_by" varchar,
        "updated_by" varchar,
        "metadata" jsonb,
        "subdomain" varchar(63) NOT NULL,
        "organization_id" uuid NOT NULL,
        "released_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "pk_help_center_released_subdomains" PRIMARY KEY ("id")
      )
    `);
    await queryRunner.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "uq_help_center_released_subdomains_subdomain" ON "help_center_released_subdomains" ("subdomain")`,
    );

    await queryRunner.query(`
      CREATE OR REPLACE FUNCTION help_centers_track_subdomain() RETURNS trigger AS $$
      BEGIN
        IF TG_OP = 'UPDATE' AND NEW.subdomain = OLD.subdomain THEN
          RETURN NULL;
        END IF;
        IF TG_OP IN ('UPDATE', 'DELETE') THEN
          INSERT INTO help_center_released_subdomains (subdomain, organization_id)
          VALUES (OLD.subdomain, OLD.organization_id)
          ON CONFLICT (subdomain) DO UPDATE
            SET organization_id = EXCLUDED.organization_id, released_at = now(), updated_at = now();
        END IF;
        IF TG_OP IN ('INSERT', 'UPDATE') THEN
          DELETE FROM help_center_released_subdomains WHERE subdomain = NEW.subdomain;
        END IF;
        RETURN NULL;
      END;
      $$ LANGUAGE plpgsql
    `);
    await queryRunner.query(
      `DROP TRIGGER IF EXISTS "help_centers_track_subdomain" ON "help_centers"`,
    );
    await queryRunner.query(`
      CREATE TRIGGER "help_centers_track_subdomain"
      AFTER INSERT OR DELETE OR UPDATE OF "subdomain" ON "help_centers"
      FOR EACH ROW EXECUTE FUNCTION help_centers_track_subdomain()
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP TRIGGER IF EXISTS "help_centers_track_subdomain" ON "help_centers"`,
    );
    await queryRunner.query(`DROP FUNCTION IF EXISTS help_centers_track_subdomain()`);
    await queryRunner.query(`DROP TABLE IF EXISTS "help_center_released_subdomains"`);
  }
}
