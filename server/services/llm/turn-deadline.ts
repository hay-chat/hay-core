/**
 * A deadline for one queued conversation turn. The orchestrator worker starts it;
 * the LLM service reads it for every chat call made inside the turn, so the
 * deadline needs no parameter through the orchestrator layers.
 *
 * @module services/llm/turn-deadline
 */

import { AsyncLocalStorage } from "node:async_hooks";

export class TurnDeadlineExceededError extends Error {
  constructor(deadlineMs: number) {
    super(`Turn deadline of ${deadlineMs}ms exceeded`);
    this.name = "TurnDeadlineExceededError";
  }
}

const turnSignal = new AsyncLocalStorage<AbortSignal>();

/**
 * Run a turn with a deadline. At the deadline the turn's signal aborts, which
 * cancels its in-flight chat call and refuses any later one; work that does not
 * read the signal runs to its own end. The turn is always awaited, never abandoned.
 * A turn that throws after its deadline rejects with `TurnDeadlineExceededError`.
 */
export async function runWithTurnDeadline<T>(
  deadlineMs: number,
  turn: () => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new TurnDeadlineExceededError(deadlineMs)),
    deadlineMs,
  );
  try {
    return await turnSignal.run(controller.signal, turn);
  } catch (error) {
    if (controller.signal.aborted) throw new TurnDeadlineExceededError(deadlineMs);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/** The signal of the turn this code runs in, if it runs in one. */
export function currentTurnSignal(): AbortSignal | undefined {
  return turnSignal.getStore();
}
