import { MigrationInterface, QueryRunner } from "typeorm";

/**
 * Tables behind the MCP server's OAuth sign-in: registered clients, pending
 * authorizations (consent request, then code) and grants (one connection of a
 * person, a client and an organization, with its current token hashes).
 */
export class CreateMcpOAuth1795000700000 implements MigrationInterface {
  name = "CreateMcpOAuth1795000700000";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "mcp_oauth_clients" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        "created_by" varchar,
        "updated_by" varchar,
        "metadata" jsonb,
        "client_name" varchar(255),
        "redirect_uris" jsonb NOT NULL,
        "registration" jsonb NOT NULL,
        CONSTRAINT "pk_mcp_oauth_clients" PRIMARY KEY ("id")
      );
    `);

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "mcp_oauth_authorizations" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        "created_by" varchar,
        "updated_by" varchar,
        "metadata" jsonb,
        "request_hash" varchar(64) NOT NULL,
        "client_id" uuid NOT NULL,
        "redirect_uri" text NOT NULL,
        "state" text,
        "code_challenge" varchar(128) NOT NULL,
        "scopes" jsonb NOT NULL,
        "resource" text,
        "expires_at" timestamptz NOT NULL,
        "user_id" uuid,
        "organization_id" uuid,
        "sso_organization_id" uuid,
        "code_hash" varchar(64),
        "consumed_at" timestamptz,
        CONSTRAINT "pk_mcp_oauth_authorizations" PRIMARY KEY ("id"),
        CONSTRAINT "fk_mcp_oauth_authorizations_client" FOREIGN KEY ("client_id")
          REFERENCES "mcp_oauth_clients"("id") ON DELETE CASCADE
      );
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "uq_mcp_oauth_authorizations_request_hash"
        ON "mcp_oauth_authorizations" ("request_hash");
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "uq_mcp_oauth_authorizations_code_hash"
        ON "mcp_oauth_authorizations" ("code_hash") WHERE "code_hash" IS NOT NULL;
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "idx_mcp_oauth_authorizations_expires_at"
        ON "mcp_oauth_authorizations" ("expires_at");
    `);

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "mcp_oauth_grants" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        "created_by" varchar,
        "updated_by" varchar,
        "metadata" jsonb,
        "organization_id" uuid NOT NULL,
        "user_id" uuid NOT NULL,
        "client_id" uuid NOT NULL,
        "scopes" jsonb NOT NULL,
        "resource" text,
        "sso_organization_id" uuid,
        "token_version" integer NOT NULL DEFAULT 0,
        "access_token_hash" varchar(64) NOT NULL,
        "access_expires_at" timestamptz NOT NULL,
        "refresh_token_hash" varchar(64) NOT NULL,
        "previous_refresh_token_hash" varchar(64),
        "refresh_expires_at" timestamptz NOT NULL,
        "last_used_at" timestamptz,
        "revoked_at" timestamptz,
        CONSTRAINT "pk_mcp_oauth_grants" PRIMARY KEY ("id"),
        CONSTRAINT "fk_mcp_oauth_grants_organization" FOREIGN KEY ("organization_id")
          REFERENCES "organizations"("id") ON DELETE CASCADE,
        CONSTRAINT "fk_mcp_oauth_grants_user" FOREIGN KEY ("user_id")
          REFERENCES "users"("id") ON DELETE CASCADE,
        CONSTRAINT "fk_mcp_oauth_grants_client" FOREIGN KEY ("client_id")
          REFERENCES "mcp_oauth_clients"("id") ON DELETE CASCADE
      );
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "idx_mcp_oauth_grants_user_org"
        ON "mcp_oauth_grants" ("user_id", "organization_id");
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "uq_mcp_oauth_grants_access_token_hash"
        ON "mcp_oauth_grants" ("access_token_hash");
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "uq_mcp_oauth_grants_refresh_token_hash"
        ON "mcp_oauth_grants" ("refresh_token_hash");
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "idx_mcp_oauth_grants_previous_refresh_token_hash"
        ON "mcp_oauth_grants" ("previous_refresh_token_hash");
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "mcp_oauth_grants"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "mcp_oauth_authorizations"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "mcp_oauth_clients"`);
  }
}
