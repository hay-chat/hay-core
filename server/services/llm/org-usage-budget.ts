/**
 * Per-organization daily AI token budget, so one organization's traffic (or
 * someone abusing its widget) can't run up an unbounded provider bill. Usage
 * is counted from the LLM usage sink; the planner checks the total before each
 * call and hands off once it is spent, and routes that start AI work on their
 * own refuse. Redis being down lets calls through:
 * this limits cost and shouldn't take support offline.
 */

import { TRPCError } from "@trpc/server";
import { config } from "@server/config/env";
import { createLogger } from "@server/lib/logger";
import { redisService } from "@server/services/redis.service";
import type { UsageEvent } from "./usage-sink";

const logger = createLogger("llm-budget");

const KEY_TTL_SECONDS = 2 * 24 * 60 * 60;
/** Far above what one call can use; a larger count is a wrong report from the provider. */
const MAX_TOKENS_PER_CALL = 2_000_000;

function budgetKey(organizationId: string): string {
  return `llm:tokens:${organizationId}:${new Date().toISOString().slice(0, 10)}`;
}

export function recordOrgUsage(event: UsageEvent): void {
  const client = redisService.getClient();
  if (!event.organizationId || !client || !redisService.isConnected()) return;
  const { totalTokens } = event.usage;
  if (!(totalTokens > 0 && totalTokens <= MAX_TOKENS_PER_CALL)) return;
  const key = budgetKey(event.organizationId);
  client
    .multi()
    .incrby(key, Math.ceil(totalTokens))
    .expire(key, KEY_TTL_SECONDS)
    .exec()
    .catch((err: unknown) => logger.warn({ err }, "Could not record AI token usage"));
}

export async function isOrgOverBudget(organizationId: string): Promise<boolean> {
  const budget = config.llm.orgDailyTokenBudget;
  const client = redisService.getClient();
  if (budget <= 0 || !client || !redisService.isConnected()) return false;
  try {
    return Number((await client.get(budgetKey(organizationId))) ?? 0) >= budget;
  } catch (err) {
    logger.warn({ err }, "Could not read AI token usage");
    return false;
  }
}

export class LlmBudgetExceededError extends TRPCError {
  constructor() {
    super({ code: "TOO_MANY_REQUESTS", message: "AI_BUDGET_REACHED" });
  }
}

/** For routes: refuses the request once the organization's daily budget is spent. */
export async function assertOrgWithinBudget(organizationId: string): Promise<void> {
  if (await isOrgOverBudget(organizationId)) throw new LlmBudgetExceededError();
}
