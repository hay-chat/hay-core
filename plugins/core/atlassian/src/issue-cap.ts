/**
 * A per-process ceiling on Jira issues filed from chat by anyone but the
 * business's own team, so one conversation cannot flood a project. Counts live
 * in memory and reset when the plugin process restarts.
 */

export const WINDOW_MS = 60 * 60 * 1000;
export const MAX_PER_PROCESS = 20;

/** Timestamps (ms) of the issues filed in the last window. */
let recent: number[] = [];

/**
 * Throws when this issue would go over the cap; otherwise counts it. Call right
 * before the create request is sent: an attempt counts even if Jira then fails.
 */
export function takeIssueSlot(now = Date.now()): void {
  recent = recent.filter((t) => now - t < WINDOW_MS);
  if (recent.length >= MAX_PER_PROCESS) {
    throw new Error(
      "NOT DONE. Too many issues were filed from chat in the last hour; hand off to the team.",
    );
  }
  recent.push(now);
}

/** Tests: forget every count. */
export function resetIssueCap(): void {
  recent = [];
}
