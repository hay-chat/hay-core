/**
 * The `trial_activated` event: a workspace does real work for a shopper for the first time.
 *
 * Activation is the first of either, outside test conversations (playground, simulation
 * runs):
 * - a person approves an action the AI asked to take (`action_approved`), or
 * - a conversation closes as a billable resolution (`resolution`).
 *
 * It happens once per organization. `organizations.trial_activated_at` is set by a
 * conditional UPDATE, so two workers seeing the first resolution at the same moment
 * report it once, and the time is recorded with or without telemetry.
 *
 * The event is sent under the organization's owner (the person who signed up), not under
 * whoever approved the action or the shopper, so it lands on the same PostHog person as
 * the signup. It carries the organization's first-touch attribution.
 *
 * @module services/trial-activation
 */

import { AppDataSource } from "@server/database/data-source";
import { captureEvent } from "@server/lib/telemetry";
import { createLogger } from "@server/lib/logger";
import {
  attributionEventProperties,
  type FirstTouchAttribution,
} from "@server/types/attribution.types";

const logger = createLogger("trial-activation");

export type TrialActivationTrigger = "action_approved" | "resolution";

/** Organizations this process already knows are activated: no query for them again. */
const knownActivated = new Set<string>();
const KNOWN_ACTIVATED_MAX = 10_000;

function remember(organizationId: string): void {
  if (knownActivated.size >= KNOWN_ACTIVATED_MAX) knownActivated.clear();
  knownActivated.add(organizationId);
}

/** For tests. */
export function resetTrialActivationCache(): void {
  knownActivated.clear();
}

/**
 * Mark the organization activated if it is not yet, and report `trial_activated` when
 * this call was the one that did. Never throws: activation reporting must not fail an
 * approval or a close.
 *
 * `actorUserId` is only the fallback distinct id for an organization with no owner.
 */
export async function reportTrialActivation(
  organizationId: string,
  trigger: TrialActivationTrigger,
  actorUserId?: string | null,
): Promise<boolean> {
  if (knownActivated.has(organizationId)) return false;

  try {
    const result: unknown = await AppDataSource.query(
      `UPDATE organizations
       SET trial_activated_at = now()
       WHERE id = $1 AND trial_activated_at IS NULL
       RETURNING first_touch_attribution, created_at`,
      [organizationId],
    );
    remember(organizationId);

    // pg returns [rows, affectedCount] for UPDATE ... RETURNING.
    const rows = (Array.isArray(result) && Array.isArray(result[0]) ? result[0] : result) as
      | Array<{ first_touch_attribution: FirstTouchAttribution | null; created_at: Date | null }>
      | undefined;
    const activated = rows?.[0];
    if (!activated) return false;

    const owners: Array<{ user_id: string }> = await AppDataSource.query(
      `SELECT user_id FROM user_organizations
       WHERE organization_id = $1 AND role = 'owner'
       ORDER BY created_at ASC
       LIMIT 1`,
      [organizationId],
    );
    const userId = owners[0]?.user_id ?? actorUserId;
    if (!userId) {
      logger.warn({ organizationId }, "Activated organization has no owner; event not sent");
      return true;
    }

    const createdAt = activated.created_at ? new Date(activated.created_at).getTime() : NaN;
    captureEvent("trial_activated", {
      userId,
      organizationId,
      properties: {
        ...attributionEventProperties(activated.first_touch_attribution),
        trigger,
        ...(Number.isFinite(createdAt)
          ? { days_since_signup: Math.floor((Date.now() - createdAt) / 86_400_000) }
          : {}),
      },
    });
    return true;
  } catch (error) {
    logger.warn({ err: error, organizationId, trigger }, "Could not record trial activation");
    return false;
  }
}
