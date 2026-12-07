import { Message, MessageIntent, MessageSentiment } from "@server/database/entities/message.entity";
import { fenceData } from "@server/services/core/prompt-data";
import { LLMService } from "../services/core/llm.service";
import { PromptService } from "../services/prompt.service";
import { createLogger } from "@server/lib/logger";
import { normalizeLanguage, type LanguageCode } from "@server/types/language.types";
import { perceiveWithJev } from "./jev-steps";

const logger = createLogger("perception");

export interface Perception {
  intent: { label: MessageIntent; score: number; rationale?: string };
  sentiment: { label: MessageSentiment; score: number };
  /** The message's language, or null when the model named one Hay does not know. */
  language: LanguageCode | null;
}

export class PerceptionLayer {
  private llmService: LLMService;
  private promptService: PromptService;

  constructor() {
    this.llmService = new LLMService();
    this.promptService = PromptService.getInstance();
    logger.debug("PerceptionLayer initialized");
  }

  async perceive(
    message: Message,
    conversationId?: string,
    organizationId?: string,
  ): Promise<Perception> {
    const log = logger.child({ organizationId, conversationId });
    log.debug(
      {
        messageId: message.id,
        messageLength: message.content.length,
      },
      "Starting intent and sentiment analysis",
    );

    // Jev first (~0.2 s). Null means off, failed or unsure: the LLM answers below.
    const fromJev = await perceiveWithJev(message, conversationId, organizationId);
    if (fromJev) {
      log.debug(
        {
          intent: fromJev.intent.label,
          intentScore: fromJev.intent.score,
          sentiment: fromJev.sentiment.label,
          language: fromJev.language,
          source: "jev",
        },
        "Perception analysis complete",
      );
      return fromJev;
    }

    // Get prompt from PromptService with conversation's language
    const perceptionPrompt = await this.promptService.getPrompt(
      "perception/intent-analysis",
      { message: fenceData(message.content) },
      { conversationId, organizationId },
    );

    log.debug({ promptLength: perceptionPrompt.length }, "Retrieved perception prompt");

    const perceptionSchema = {
      type: "object",
      properties: {
        intent: {
          type: "object",
          properties: {
            label: {
              type: "string",
              enum: Object.values(MessageIntent),
            },
            score: { type: "number", minimum: 0, maximum: 1 },
          },
          required: ["label", "score"],
          additionalProperties: false,
        },
        sentiment: {
          type: "object",
          properties: {
            label: {
              type: "string",
              enum: Object.values(MessageSentiment),
            },
            score: { type: "number", minimum: 0, maximum: 1 },
          },
          required: ["label", "score"],
          additionalProperties: false,
        },
        language: {
          type: "string",
          description:
            "ISO 639-1 two-letter language code (e.g., 'en', 'pt', 'es', 'sv', 'ja'). " +
            "'pt' means Brazilian Portuguese: use 'pt-PT' for European Portuguese. " +
            "'zh' means Simplified Chinese: use 'zh-Hant' for Traditional Chinese.",
          pattern: "^[a-z]{2}(-[A-Za-z]{2,4})?$",
        },
      },
      required: ["intent", "sentiment", "language"],
      additionalProperties: false,
    };

    log.debug("Invoking LLM for perception analysis");

    const perception = await this.llmService.invoke({
      caller: "perception",
      prompt: perceptionPrompt,
      jsonSchema: perceptionSchema,
      // Intent/sentiment/language classification against a strict schema. Medium
      // rather than easy: `intent.label` drives conversation closing in run.ts, so
      // a misread is user-visible — and easy is only ~0.3pp cheaper.
      tier: "medium",
      organizationId,
    });

    const raw = JSON.parse(perception) as Omit<Perception, "language"> & { language: string };
    const result: Perception = { ...raw, language: normalizeLanguage(raw.language) };

    log.debug(
      {
        intent: result.intent.label,
        intentScore: result.intent.score,
        sentiment: result.sentiment.label,
        sentimentScore: result.sentiment.score,
        language: result.language,
        rawLanguage: raw.language,
      },
      "Perception analysis complete",
    );

    return result;
  }
}
