/**
 * The orchestrator steps Jev can answer: perception and playbook selection.
 *
 * Each function returns `null` when the step must run on the LLM instead: Jev is
 * off or failed (see `askJev`), or it answered below the confidence floor. The
 * floors come from a labelled benchmark (90 messages, en + pt): the only wrong
 * playbook pick had confidence 0.49, and correct picks sat above 0.9 at p10.
 *
 * @module orchestrator/jev-steps
 */

import {
  Message,
  MessageIntent,
  MessageSentiment,
  MessageType,
} from "@server/database/entities/message.entity";
import type { Playbook } from "@server/database/entities/playbook.entity";
import { createLogger } from "@server/lib/logger";
import { askJev, JEV_MAX_CHOICES, type JevChoiceQuestion } from "@server/services/jev/jev.service";
import { LANGUAGE_CODES, languageName, normalizeLanguage } from "@server/types/language.types";
import type { Perception } from "./perception.layer";

const logger = createLogger("jev-steps");

/** Below this, intent or language goes back to the LLM. */
export const PERCEPTION_MIN_CONFIDENCE = 0.5;
/** Below this, playbook selection goes back to the LLM. */
export const PLAYBOOK_MIN_CONFIDENCE = 0.6;

/** Option name for "no playbook fits". Playbook ids are UUIDs, so it cannot collide. */
const NO_PLAYBOOK = "none";
/** Bounds on the transcript sent for playbook selection. */
const MAX_EARLIER_MESSAGES = 30;
const MAX_MESSAGE_CHARS = 4000;

// Mirrors the rules in prompts/en/perception/intent-analysis.md. `unknown` is left
// out on purpose: it is the stored default for a message with no perception.
const INTENT_QUESTION: JevChoiceQuestion = {
  type: "choice",
  instructions: "What is the intent of this customer message in a support chat?",
  criteria: {
    [MessageIntent.GREET]:
      "A greeting, or a plain thank-you / expression of gratitude with nothing else asked.",
    [MessageIntent.QUESTION]:
      "Asks for information (about an order, a product, a policy, the assistant itself, anything).",
    [MessageIntent.REQUEST]:
      "Wants something done or reports a problem to be fixed: cancel, change, return, refund, replace, or a service request such as 'cancel my subscription'.",
    [MessageIntent.HANDOFF]:
      "Asks to talk to a human, a person, an agent or the team, even if the message also says what it is about. Asking whether the assistant is a bot is NOT handoff.",
    [MessageIntent.CLOSE_SATISFIED]:
      "EXPLICITLY ends the conversation and is content: 'bye', 'that's all', 'I'm done', 'no more questions'. A thank-you alone is not enough.",
    [MessageIntent.CLOSE_UNSATISFIED]:
      "EXPLICITLY ends the conversation and is unhappy: gives up, says goodbye angrily. A complaint, 'too expensive' or 'not interested' alone is NOT this.",
    [MessageIntent.OTHER]:
      "A statement, feedback, a short acknowledgement or an answer to a question that fits none of the above.",
  },
};

const SENTIMENT_QUESTION: JevChoiceQuestion = {
  type: "choice",
  instructions: "What is the emotional tone of this customer message?",
  criteria: {
    [MessageSentiment.POSITIVE]: "Happy, grateful, pleased.",
    [MessageSentiment.NEUTRAL]: "Matter-of-fact, no clear emotion.",
    [MessageSentiment.NEGATIVE]:
      "Upset, frustrated, angry, disappointed, or reporting a bad experience.",
  },
};

const LANGUAGE_QUESTION: JevChoiceQuestion = {
  type: "choice",
  instructions: "In which language is this customer message written?",
  criteria: Object.fromEntries(LANGUAGE_CODES.map((code) => [code, languageName(code)])),
};

/** Intent, sentiment and language in one Jev request. */
export async function perceiveWithJev(
  message: Message,
  conversationId?: string,
  organizationId?: string,
): Promise<Perception | null> {
  const answers = await askJev({
    caller: "perception",
    organizationId,
    state: { customer_message: message.content.slice(0, MAX_MESSAGE_CHARS) },
    questions: {
      intent: INTENT_QUESTION,
      sentiment: SENTIMENT_QUESTION,
      language: LANGUAGE_QUESTION,
    },
  });
  if (!answers) return null;

  const { intent, sentiment, language } = answers;
  if (
    intent.confidence < PERCEPTION_MIN_CONFIDENCE ||
    language.confidence < PERCEPTION_MIN_CONFIDENCE
  ) {
    logger.debug(
      {
        organizationId,
        conversationId,
        intent: intent.choice,
        intentConfidence: intent.confidence,
        language: language.choice,
        languageConfidence: language.confidence,
      },
      "Jev perception below the confidence floor, using the LLM",
    );
    return null;
  }

  return {
    intent: { label: intent.choice as MessageIntent, score: intent.confidence },
    sentiment: { label: sentiment.choice as MessageSentiment, score: sentiment.confidence },
    language: normalizeLanguage(language.choice),
  };
}

/**
 * Pick the playbook for a conversation with one Jev `choice` question (one option
 * per playbook plus "none").
 *
 * Returns `{ playbook }` when Jev decided (`playbook: null` = no playbook fits) and
 * `null` when the LLM must decide.
 */
export async function selectPlaybookWithJev(
  messages: Message[],
  playbooks: Playbook[],
  organizationId?: string,
): Promise<{ playbook: Playbook | null } | null> {
  if (playbooks.length === 0 || playbooks.length > JEV_MAX_CHOICES - 1) return null;

  const lastCustomerIndex = messages.map((m) => m.type).lastIndexOf(MessageType.CUSTOMER);
  if (lastCustomerIndex === -1) return null;

  const text = (m: Message) => (m.content ?? "").slice(0, MAX_MESSAGE_CHARS);
  const earlier = messages
    .slice(0, lastCustomerIndex)
    .slice(-MAX_EARLIER_MESSAGES)
    .map((m) => ({
      from: m.type === MessageType.CUSTOMER ? "customer" : "assistant",
      text: text(m),
    }));

  const criteria: Record<string, string> = {
    [NO_PLAYBOOK]:
      "No playbook fits: a greeting, thanks, goodbye, small talk, a request for a human with no topic, or a topic none of the playbooks covers.",
  };
  for (const p of playbooks) {
    criteria[p.id] = [p.title, p.trigger && `Use when: ${p.trigger}`, p.description]
      .filter(Boolean)
      .join(". ");
  }

  const answers = await askJev({
    caller: "playbook-selection",
    organizationId,
    state: {
      ...(earlier.length > 0 && { earlier_messages: earlier }),
      latest_customer_message: text(messages[lastCustomerIndex]),
    },
    questions: {
      playbook: {
        type: "choice",
        instructions:
          "Which support playbook, if any, should the assistant follow for what the customer wants in this conversation?",
        criteria,
      } satisfies JevChoiceQuestion,
    },
  });
  if (!answers) return null;

  const { choice, confidence } = answers.playbook;
  if (confidence < PLAYBOOK_MIN_CONFIDENCE) {
    logger.debug(
      { organizationId, choice, confidence },
      "Jev playbook selection below the confidence floor, using the LLM",
    );
    return null;
  }

  const playbook = choice === NO_PLAYBOOK ? null : (playbooks.find((p) => p.id === choice) ?? null);
  logger.debug(
    { organizationId, playbookId: playbook?.id ?? null, confidence },
    "Jev selected playbook",
  );
  return { playbook };
}
