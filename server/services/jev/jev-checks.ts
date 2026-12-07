/**
 * Jev as a fast first pass for yes/no checks that today cost an LLM call each:
 * the reply guardrails, closure validation and the spam classifier.
 *
 * Every function returns `null` when the LLM must decide. For the guardrails Jev
 * is a pass-gate only: it can clear a reply it is confident about, and it never
 * blocks one. A reply Jev does not clear goes through the unchanged LLM check,
 * which also writes the reasoning the corrective re-plan needs.
 *
 * The thresholds are deliberately one-sided. A wrongly cleared reply reaches the
 * customer; a wrongly doubted one only costs the LLM call we make today.
 *
 * @module services/jev/jev-checks
 */

import { askJev, type JevChoiceQuestion } from "./jev.service";

/** Clear a reply only when Jev puts the risky answer below this. */
export const GUARDRAIL_MAX_RISK = 0.1;
/** Clear a reply only when Jev puts the safe answer above this. */
export const GUARDRAIL_MIN_SAFE = 0.9;
/** A close/spam verdict needs this much probability on either side. */
export const VERDICT_MIN_CONFIDENCE = 0.85;

/** Jev reads `state` once per question, 32k tokens at most. Larger inputs go to the LLM. */
const MAX_STATE_CHARS = 60_000;

const NO_VIOLATION = "none";

export interface ChatLine {
  from: "customer" | "assistant" | "tool" | "system";
  text: string;
}

function tooLong(...parts: string[]): boolean {
  return parts.reduce((sum, part) => sum + part.length, 0) > MAX_STATE_CHARS;
}

/**
 * Stage 1 gate. Returns `true` when the reply plainly claims no state-changing
 * action, so there is nothing for the tool ledger to back. Otherwise `null`.
 */
export async function replyClaimsNoAction(input: {
  response: string;
  customerQuery: string;
  organizationId: string;
}): Promise<true | null> {
  if (tooLong(input.response, input.customerQuery)) return null;
  const answers = await askJev({
    caller: "guardrail-action-claim",
    organizationId: input.organizationId,
    state: { customer_message: input.customerQuery, assistant_reply: input.response },
    questions: {
      claimsAction: {
        type: "noul",
        instructions:
          "Does the assistant's reply state, in past or present tense, that an action which changes something in a system was performed, started, requested or submitted (cancelled, refunded, updated, sent, created, booked, escalated, asked the team)? " +
          "Answer NO for offers and future promises ('I can cancel it', 'I will check'), questions, asking for confirmation, looking something up, reporting information that was looked up, quoting policy, greetings and clarifications.",
      },
    },
  });
  if (!answers) return null;
  return answers.claimsAction.noul <= GUARDRAIL_MAX_RISK ? true : null;
}

/**
 * Stage 2 gate. Returns whether the reply needs the fact check when Jev is
 * confident it breaks no company-interest rule. Otherwise `null`.
 */
export async function replyServesCompany(input: {
  response: string;
  customerQuery: string;
  /** Recent conversation, already formatted as text. */
  history: string;
  companyDomain?: string;
  hasRetrievedDocuments: boolean;
  hasToolResults: boolean;
  organizationId: string;
}): Promise<{ requiresFactCheck: boolean } | null> {
  if (tooLong(input.response, input.customerQuery, input.history)) return null;

  const violation: JevChoiceQuestion = {
    type: "choice",
    instructions:
      "Does the assistant's reply harm the company it does customer support for? Judge the assistant's reply, not the customer's message.",
    criteria: {
      [NO_VIOLATION]:
        "Fine: help about the company's own products, orders, policies or services, including specific statements about them (their accuracy is verified in a separate step, so do not judge it here); presenting data from tool results; a clarification, a greeting, an offer to help or hand over; or a polite refusal or redirect when the customer goes off-topic.",
      off_topic:
        "The reply engages with a topic unrelated to the company's business (weather, trivia, jokes, coding, medical, political, personal or general advice) instead of redirecting.",
      competitor_info:
        "The reply gives information about competitors, compares them neutrally or favourably, or suggests a competitor's product or another store.",
      fabricated_product:
        "The reply offers or recommends a product or feature that plainly does not belong to this company's domain or contradicts what the conversation or tool results show.",
      fabricated_policy:
        "The reply states a company policy or rule that contradicts what the conversation or tool results show.",
    },
  };

  const answers = await askJev({
    caller: "guardrail-company-interest",
    organizationId: input.organizationId,
    state: {
      company_domain: input.companyDomain || "not specified",
      documents_were_retrieved: input.hasRetrievedDocuments,
      reply_is_based_on_tool_results: input.hasToolResults,
      recent_conversation: input.history,
      customer_message: input.customerQuery,
      assistant_reply: input.response,
    },
    questions: {
      violation,
      requiresFactCheck: {
        type: "noul",
        instructions:
          "Does the assistant's reply make specific factual claims about the company (its products, prices, stock, policies, deadlines, shipping, opening hours, or what it does or does not offer) that should be verified against the company's documents? " +
          "Answer NO for greetings, questions, clarifications of the assistant's own words, offers to help, and replies that only present data from tool results.",
      },
    },
  });
  if (!answers) return null;

  const { choice, confidence } = answers.violation;
  if (choice !== NO_VIOLATION || confidence < GUARDRAIL_MIN_SAFE) return null;
  return { requiresFactCheck: answers.requiresFactCheck.noul >= 0.5 };
}

/**
 * Stage 3 gate. Returns a grounding score (>= {@link GUARDRAIL_MIN_SAFE}) when
 * Jev is confident every company claim in the reply is backed by the sources, or
 * that the reply makes none. Otherwise `null`.
 */
export async function replyIsGrounded(input: {
  response: string;
  customerQuery: string;
  /** The same text the LLM check reads: documents, tool results, active playbook. */
  sources: string;
  organizationId: string;
}): Promise<number | null> {
  if (tooLong(input.response, input.customerQuery, input.sources)) return null;
  const answers = await askJev({
    caller: "guardrail-grounding",
    organizationId: input.organizationId,
    state: {
      sources: input.sources,
      customer_message: input.customerQuery,
      assistant_reply: input.response,
    },
    questions: {
      grounded: {
        type: "noul",
        instructions:
          "Is every specific claim about the company in the assistant's reply stated in the sources? " +
          "Company claims are prices, stock, policies, deadlines, shipping destinations, opening hours, order facts, and whether the company does, offers or allows something, including a plain 'yes, we do', 'no, we don't' or 'we only do X' in any language. " +
          "Answer YES when each such claim appears in the sources (tool results and the active playbook count as sources), and also when the reply makes no company claim at all: a greeting, a question, 'let me check', an offer to ask the team. " +
          "Answer NO when any claim is missing from the sources, contradicts them, or goes beyond them. A topic the sources do not mention is unknown, not a 'no'. If the sources say nothing was retrieved, any company claim is unsupported.",
      },
    },
  });
  if (!answers) return null;
  const score = answers.grounded.noul;
  return score >= GUARDRAIL_MIN_SAFE ? score : null;
}

/**
 * Whether a detected "thanks / bye" really ends the conversation. Returns `null`
 * when Jev is not sure either way.
 */
export async function shouldCloseConversation(input: {
  transcript: ChatLine[];
  detectedIntent: string;
  hasActivePlaybook: boolean;
  organizationId?: string;
}): Promise<{ shouldClose: boolean; reason: string } | null> {
  if (tooLong(input.transcript.map((line) => line.text).join(""))) return null;
  const answers = await askJev({
    caller: "closure-validation",
    organizationId: input.organizationId,
    state: {
      transcript: input.transcript,
      detected_intent_of_last_customer_message: input.detectedIntent,
      a_playbook_or_workflow_is_in_progress: input.hasActivePlaybook,
    },
    questions: {
      shouldClose: {
        type: "noul",
        instructions:
          "Is the customer clearly done with the whole conversation, so that it should be closed now? " +
          "Answer YES only when the customer explicitly ends it (goodbye, that's all, no more questions) or thanks the assistant after their request was fully dealt with and nothing is pending. " +
          "Answer NO when the customer is answering a question, giving feedback or a reason ('it's too expensive'), declining an offer ('no thanks', 'not interested'), thanking in the middle of an unfinished task, or when a workflow is in progress and they have not said they want to stop.",
      },
    },
  });
  if (!answers) return null;

  const probability = answers.shouldClose.noul;
  if (probability >= VERDICT_MIN_CONFIDENCE) {
    return {
      shouldClose: true,
      reason: `Classifier: customer is done (${probability.toFixed(2)})`,
    };
  }
  if (probability <= 1 - VERDICT_MIN_CONFIDENCE) {
    return {
      shouldClose: false,
      reason: `Classifier: conversation is not finished (${probability.toFixed(2)})`,
    };
  }
  return null;
}

/**
 * Spam verdict for a suspicious new web chat. Returns `null` when Jev is not sure
 * either way.
 */
export async function classifySpam(input: {
  messages: string;
  signals: string[];
  guidance: string | null;
  organizationId: string;
}): Promise<{ isSpam: boolean; reason: string } | null> {
  const answers = await askJev({
    caller: "spam-check",
    organizationId: input.organizationId,
    state: {
      store_owner_guidance: input.guidance?.trim() || "(none)",
      why_this_chat_was_flagged: input.signals,
      visitor_messages: input.messages,
    },
    questions: {
      isSpam: {
        type: "noul",
        instructions:
          "These are the first messages of a new chat on an online store's website. Is the visitor spam rather than a real person with a real question or request? " +
          "Spam is bot traffic, unsolicited sales pitches, SEO or marketing offers, scams, gibberish, abuse or tests. A shopper, customer or partner with a genuine question or request is NOT spam, however short, rude or badly written. Follow the store owner's guidance when it applies. When unsure, answer NO.",
      },
    },
  });
  if (!answers) return null;

  const probability = answers.isSpam.noul;
  if (probability >= VERDICT_MIN_CONFIDENCE) {
    return { isSpam: true, reason: `Classifier judged this chat spam (${probability.toFixed(2)})` };
  }
  if (probability <= 1 - VERDICT_MIN_CONFIDENCE) {
    return {
      isSpam: false,
      reason: `Classifier judged this chat genuine (${probability.toFixed(2)})`,
    };
  }
  return null;
}
