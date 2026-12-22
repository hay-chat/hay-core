import { MigrationInterface, QueryRunner } from "typeorm";

/**
 * Paid-ad funnel, on the organization:
 * - `first_touch_attribution`: the campaign the signup came from (utm_* and, with
 *   marketing consent, ad click IDs), sent by the operator's onboarding service.
 * - `trial_activated_at`: when the workspace first did real work for a shopper (the first
 *   approved action or billable resolution outside test conversations). Set once; the
 *   `trial_activated` event fires on the change.
 *
 * Organizations that were already active are marked with the time it first happened, so
 * the event is not sent for them as if it were new.
 */
export class AddOrganizationAttributionAndActivation1795000600000 implements MigrationInterface {
  name = "AddOrganizationAttributionAndActivation1795000600000";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "organizations"
        ADD COLUMN IF NOT EXISTS "first_touch_attribution" jsonb,
        ADD COLUMN IF NOT EXISTS "trial_activated_at" timestamptz;
    `);
    await queryRunner.query(`
      UPDATE "organizations" o
      SET "trial_activated_at" = first_activity.at
      FROM (
        SELECT organization_id, MIN(at) AS at
        FROM (
          SELECT organization_id, closed_at AS at
          FROM conversation_outcomes
          WHERE billable = true
          UNION ALL
          SELECT p.organization_id, p.decided_at AS at
          FROM pending_actions p
          JOIN conversations c ON c.id = p.conversation_id
          WHERE p.status IN ('approved', 'executed', 'failed')
            AND p.decided_at IS NOT NULL
            -- Not a test conversation (isTestConversation). IS NOT TRUE, because a
            -- missing key makes the whole test NULL.
            AND (
              c.metadata->>'sourceId' = 'playground'
              OR c.metadata->>'isPlayground' = 'true'
              OR jsonb_typeof(c.metadata->'runKind') = 'string'
            ) IS NOT TRUE
        ) activity
        GROUP BY organization_id
      ) first_activity
      WHERE first_activity.organization_id = o.id
        AND o."trial_activated_at" IS NULL;
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "organizations"
        DROP COLUMN IF EXISTS "trial_activated_at",
        DROP COLUMN IF EXISTS "first_touch_attribution";
    `);
  }
}
