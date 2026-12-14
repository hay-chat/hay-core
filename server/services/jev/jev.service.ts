/**
 * Jev (TypeSafe System One) client for typed classification.
 *
 * Jev is not an LLM: one request carries a `state` and a set of typed questions
 * (`choice`, `score`, `noul`) and returns a label with probabilities in ~0.2 s.
 * The orchestrator uses it for steps that only classify (perception, playbook
 * selection). Every caller keeps its LLM path and falls back to it whenever
 * {@link askJev} returns `null`.
 *
 * `askJev` never throws. It returns `null` when Jev is off, the organization is
 * not eligible, the breaker is open, or the request failed or timed out.
 *
 * @module services/jev/jev.service
 */

import { config } from "@server/config/env";
import { createLogger } from "@server/lib/logger";
import { llmProviderFactory } from "@server/services/llm/llm-provider.factory";
import { emitUsage } from "@server/services/llm/usage-sink";

const logger = createLogger("jev");

/** A description Jev reads next to an option. */
type Criterion = string;

export interface JevChoiceQuestion {
  type: "choice";
  instructions: string;
  /** Option name -> description. The model reads the description, not the name. Max 255. */
  criteria: Record<string, Criterion>;
}

export interface JevNoulQuestion {
  type: "noul";
  instructions: string;
}

export type JevQuestion = JevChoiceQuestion | JevNoulQuestion;

export interface JevChoiceAnswer {
  type: "choice";
  choice: string;
  confidence: number;
  probabilities: Record<string, number>;
}

export interface JevNoulAnswer {
  type: "noul";
  /** Probability of "yes". */
  noul: number;
}

type AnswerFor<Q extends JevQuestion> = Q extends JevChoiceQuestion
  ? JevChoiceAnswer
  : JevNoulAnswer;

export type JevAnswers<Q extends Record<string, JevQuestion>> = { [K in keyof Q]: AnswerFor<Q[K]> };

export interface JevRequest<Q extends Record<string, JevQuestion>> {
  /** Step name, for logs (same role as the LLM service's `caller`). */
  caller: string;
  organizationId?: string;
  /** The content every question refers to. */
  state: unknown;
  questions: Q;
}

/** Jev's hard limit on options in one `choice` question. */
export const JEV_MAX_CHOICES = 255;

/** Consecutive failures before Jev is skipped for {@link BREAKER_OPEN_MS}. */
const BREAKER_THRESHOLD = 3;
const BREAKER_OPEN_MS = 60_000;

let consecutiveFailures = 0;
let breakerOpenUntil = 0;

/** Test seam: forget past failures. */
export function resetJevBreaker(): void {
  consecutiveFailures = 0;
  breakerOpenUntil = 0;
}

function recordFailure(): void {
  consecutiveFailures += 1;
  if (consecutiveFailures >= BREAKER_THRESHOLD) {
    breakerOpenUntil = Date.now() + BREAKER_OPEN_MS;
    logger.warn(
      { consecutiveFailures, openForMs: BREAKER_OPEN_MS },
      "Jev breaker open, steps use the LLM until it closes",
    );
  }
}

/**
 * Whether this organization's classification steps may go to Jev.
 *
 * Only organizations on Hay's default AI bundle are eligible. An EU-only org, or
 * one that configured its own AI provider, chose where its data is processed, and
 * Jev is a different processor.
 */
async function isEligible(organizationId?: string): Promise<boolean> {
  if (!config.jev.enabled || !config.jev.apiKey) return false;
  // Without an organization there is no AI setting to read, so the LLM path decides.
  if (!organizationId) return false;
  return llmProviderFactory.usesManagedDefault(organizationId);
}

function isAnswerShape(question: JevQuestion, answer: unknown): boolean {
  if (!answer || typeof answer !== "object") return false;
  const a = answer as Record<string, unknown>;
  if (question.type === "noul") return typeof a.noul === "number";
  return (
    typeof a.choice === "string" &&
    Object.prototype.hasOwnProperty.call(question.criteria, a.choice) &&
    typeof a.confidence === "number"
  );
}

/**
 * Ask Jev a set of questions about `state`. Returns `null` when the caller must
 * use its LLM path instead.
 */
export async function askJev<Q extends Record<string, JevQuestion>>(
  request: JevRequest<Q>,
): Promise<JevAnswers<Q> | null> {
  const { caller, organizationId, state, questions } = request;
  const fields = { organizationId, caller };

  try {
    if (!(await isEligible(organizationId))) return null;
  } catch (err) {
    logger.warn({ ...fields, err }, "Jev eligibility check failed, using the LLM");
    return null;
  }
  if (Date.now() < breakerOpenUntil) return null;

  const startedAt = Date.now();
  try {
    const response = await fetch(`${config.jev.baseUrl}/v1/systemone`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.jev.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ model: config.jev.model, state, questions }),
      signal: AbortSignal.timeout(config.jev.timeoutMs),
    });
    if (!response.ok) {
      throw new Error(`Jev HTTP ${response.status}`);
    }

    const body = (await response.json()) as {
      model?: string;
      answers?: Record<string, unknown>;
      usage?: { input_tokens?: number; output_tokens?: number };
    };
    for (const [name, question] of Object.entries(questions)) {
      if (!isAnswerShape(question, body.answers?.[name])) {
        throw new Error(`Jev answer "${name}" is missing or malformed`);
      }
    }

    consecutiveFailures = 0;
    const model = body.model ?? config.jev.model;
    const promptTokens = body.usage?.input_tokens ?? 0;
    const completionTokens = body.usage?.output_tokens ?? 0;
    emitUsage({
      kind: "chat",
      usage: {
        promptTokens,
        cachedPromptTokens: 0,
        completionTokens,
        totalTokens: promptTokens + completionTokens,
        estimated: false,
      },
      model,
      provider: "typesafe",
      organizationId,
      region: "default",
    });
    logger.debug(
      { ...fields, durationMs: Date.now() - startedAt, provider: "typesafe", model, promptTokens },
      "Jev completed",
    );
    return body.answers as JevAnswers<Q>;
  } catch (err) {
    recordFailure();
    logger.warn(
      { ...fields, err, durationMs: Date.now() - startedAt },
      "Jev failed, using the LLM",
    );
    return null;
  }
}
