import { ConversationRepository } from "@server/repositories/conversation.repository";
import { MessageRepository } from "@server/repositories/message.repository";
import { Message, MessageType } from "@server/database/entities/message.entity";
import { LLMService } from "@server/services/core/llm.service";
import { getUTCNow } from "@server/utils/date.utils";
import { hookManager } from "@server/services/hooks/hook-manager";
import { PromptService } from "@server/services/prompt.service";
import { createLogger } from "@server/lib/logger";
import { getAiReplyBlocker, recheckAiReply } from "./reply-guard";
import { closureCopy } from "./closure-copy";
import { checkReplyMedia } from "./reply-media";
import { fenceData } from "@server/services/core/prompt-data";
import type { Conversation } from "@server/database/entities/conversation.entity";
import { DEFAULT_LANGUAGE, languageName, normalizeLanguage } from "@server/types/language.types";
import { resetSummaryTranslations } from "@server/services/conversation-translations.service";
import { shouldCloseConversation } from "@server/services/jev/jev-checks";

const logger = createLogger("conversation-utils");

const conversationRepository = new ConversationRepository();
const messageRepository = new MessageRepository();
const llmService = new LLMService();
const promptService = PromptService.getInstance();

/**
 * Generate a conversation title using AI based on conversation content
 */
export async function generateConversationTitle(
  conversationId: string,
  organizationId: string,
  force: boolean = false,
): Promise<void> {
  const log = logger.child({ organizationId, conversationId });
  try {
    const conversation = await conversationRepository.findById(conversationId);
    if (!conversation || conversation.organization_id !== organizationId) {
      throw new Error("Conversation not found");
    }

    // Only generate title if not already set or if forced
    if (!force && conversation.title && conversation.title.trim() !== "") {
      return;
    }

    // Get messages for context
    const messages = await conversation.getMessages();
    const publicMessages = messages.filter(
      (m) => m.type === MessageType.CUSTOMER || m.type === MessageType.BOT_AGENT,
    );

    if (publicMessages.length < 2) {
      return; // Need at least some conversation to generate title
    }

    const conversationContext = publicMessages
      .slice(0, 10) // Use first 10 messages
      .map((m) => `${m.type === MessageType.CUSTOMER ? "Customer" : "Assistant"}: ${m.content}`)
      .join("\n");

    const prompt = await promptService.getPrompt(
      "conversation/title-generation",
      { conversationContext: fenceData(conversationContext) },
      { conversationId, organizationId },
    );

    const response = await llmService.invoke({
      caller: "title",
      prompt,
      // Title generation is a short summarisation with no downstream decision.
      tier: "easy",
      organizationId,
    });

    const title = response.trim().replace(/^["']|["']$/g, ""); // Remove quotes if present

    await conversationRepository.update(conversationId, organizationId, {
      title: title.substring(0, 255), // Ensure it fits in the column
    });

    log.debug({ title }, "Generated conversation title");
  } catch (error) {
    log.error({ err: error }, "Error generating conversation title");
    // Don't throw - title generation is not critical
  }
}

/** "photo", "PDF", "video", "audio" or "file", for the transcript the summary is written from. */
function attachmentKind(type: string): string {
  if (type.startsWith("image/")) return "photo";
  if (type === "application/pdf") return "PDF";
  if (type.startsWith("video/")) return "video";
  if (type.startsWith("audio/")) return "audio";
  return "file";
}

/**
 * One transcript line for the hand-off summary (D8-10). Files are listed so
 * the summary can tell the agent what the customer sent:
 * `Customer: It arrived broken [Attachments: box.jpg (photo: Crushed box.), invoice.pdf (PDF)]`.
 */
export function handoffTranscriptLine(
  message: Pick<Message, "type" | "content" | "attachments">,
): string {
  const speaker = message.type === MessageType.CUSTOMER ? "Customer" : "Assistant";
  const files = (message.attachments ?? [])
    .map((attachment) => {
      // What the vision pass read (D8-11), so the summary can say what the photo shows.
      // Withheld ID/card images (D8-12) carry no description at all.
      const analysis = attachment.analysis;
      const read = analysis?.withheld
        ? "withheld for privacy"
        : analysis?.status === "done"
          ? analysis.description
          : "";
      return `${attachment.name || "file"} (${attachmentKind(attachment.type ?? "")}${read ? `: ${read}` : ""})`;
    })
    .join(", ");
  return `${speaker}: ${message.content}${files ? ` [Attachments: ${files}]` : ""}`;
}

/**
 * Generate a handoff summary for a human agent taking over the conversation.
 * Called when a conversation flips to pending-human.
 */
export async function generateHandoffSummary(
  conversationId: string,
  organizationId: string,
  force: boolean = false,
): Promise<void> {
  const log = logger.child({ organizationId, conversationId });
  try {
    const conversation = await conversationRepository.findById(conversationId);
    if (!conversation || conversation.organization_id !== organizationId) {
      throw new Error("Conversation not found");
    }

    if (!force && conversation.summary && conversation.summary.trim() !== "") {
      return;
    }

    const messages = await conversation.getMessages();
    const publicMessages = messages.filter(
      (m) => m.type === MessageType.CUSTOMER || m.type === MessageType.BOT_AGENT,
    );

    if (publicMessages.length === 0) {
      return;
    }

    const conversationContext = publicMessages
      .slice(-15) // Most recent messages carry the handoff context
      .map(handoffTranscriptLine)
      .join("\n");

    // Written for the team, so in the organization's language rather than
    // the customer's: readers with another translation language get it
    // translated (conversations.translateTexts).
    const summaryLanguage =
      normalizeLanguage(conversation.organization?.defaultLanguage) ?? DEFAULT_LANGUAGE;
    const prompt = await promptService.getPrompt(
      "conversation/handoff-summary",
      {
        conversationContext: fenceData(conversationContext),
        languageName: languageName(summaryLanguage, summaryLanguage.startsWith("pt") ? "pt" : "en"),
      },
      { conversationId, organizationId, language: summaryLanguage },
    );

    const response = await llmService.invoke({
      caller: "handoff-summary",
      prompt,
      // Summarising a transcript for a human agent — no tool use, no planning.
      tier: "medium",
      organizationId,
    });

    const summary = response.trim().replace(/^["']|["']$/g, "");

    await conversationRepository.update(conversationId, organizationId, {
      summary,
    });
    await resetSummaryTranslations({
      conversationId,
      organizationId,
      summary,
      language: summaryLanguage,
    }).catch((error) => log.warn({ err: error }, "Could not reset summary translations"));

    log.debug({ summary }, "Generated handoff summary");
  } catch (error) {
    log.error({ err: error }, "Error generating handoff summary");
    // Don't throw - summary generation is not critical
  }
}

/** The language the customer last wrote in, then the conversation's, then the organization's. */
export function customerLanguage(
  messages: Message[],
  conversation: Conversation,
): string | undefined {
  const detected = messages.filter((m) => m.type === MessageType.CUSTOMER && m.detectedLanguage);
  return (
    detected[detected.length - 1]?.detectedLanguage ||
    conversation.language ||
    conversation.organization?.defaultLanguage
  );
}

/**
 * Send a contextual inactivity warning message to the user.
 * Returns whether a warning was sent: never while a human holds the
 * conversation or the agent or organization is paused (D11-2).
 */
export async function sendInactivityWarning(
  conversationId: string,
  organizationId: string,
): Promise<boolean> {
  const log = logger.child({ organizationId, conversationId });
  try {
    const conversation = await conversationRepository.findById(conversationId);
    if (!conversation || conversation.organization_id !== organizationId) {
      throw new Error("Conversation not found");
    }

    const blocker = getAiReplyBlocker(conversation);
    if (blocker) {
      log.debug({ blocker }, "Skipping inactivity warning - AI may not reply");
      return false;
    }

    // Get recent messages for context
    const messages = await conversation.getMessages();
    const recentMessages = messages
      .filter((m) => m.type === MessageType.CUSTOMER || m.type === MessageType.BOT_AGENT)
      .slice(-5); // Last 5 messages

    if (recentMessages.length === 0) {
      return false;
    }

    const conversationContext = recentMessages
      .map((m) => `${m.type === MessageType.CUSTOMER ? "Customer" : "Assistant"}: ${m.content}`)
      .join("\n");

    const prompt = await promptService.getPrompt(
      "conversation/inactivity-check",
      {
        conversationContext: fenceData(conversationContext),
        languageName: languageName(customerLanguage(messages, conversation)),
      },
      { conversationId: conversation.id, organizationId },
    );

    const response = await llmService.invoke({
      caller: "inactivity-warning",
      prompt,
      // Short inactivity nudge from the last 5 messages.
      tier: "easy",
      organizationId,
    });

    // The LLM call took a while; the owner may have taken over meanwhile.
    const blockerAfterLlm = await recheckAiReply(conversationId);
    if (blockerAfterLlm) {
      log.debug({ blocker: blockerAfterLlm }, "Dropped inactivity warning - AI may not reply");
      return false;
    }

    // Add the warning message to the conversation
    const warning = {
      content: response.trim(),
      type: MessageType.BOT_AGENT,
      sender: "system",
      metadata: {
        isInactivityWarning: true,
        warningTimestamp: getUTCNow().toISOString(),
      },
    };
    await conversation.addMessage(await checkReplyMedia(conversation, warning, log));

    log.debug("Sent inactivity warning");
    return true;
  } catch (error) {
    log.error({ err: error }, "Error sending inactivity warning");
    throw error;
  }
}

/**
 * Close an inactive conversation with an appropriate message.
 * Does nothing while a human holds the conversation or the agent or
 * organization is paused: the owner decides when it ends (D11-2).
 */
export async function closeInactiveConversation(
  conversationId: string,
  organizationId: string,
  timeSinceLastMessage: number,
  sendMessage: boolean = true,
): Promise<void> {
  const log = logger.child({ organizationId, conversationId });
  try {
    const conversation = await conversationRepository.findById(conversationId);
    if (
      !conversation ||
      conversation.organization_id !== organizationId ||
      conversation.status !== "open"
    ) {
      return;
    }

    const blocker = getAiReplyBlocker(conversation);
    if (blocker) {
      log.debug({ blocker }, "Skipping inactivity close - AI may not reply");
      return;
    }

    // Generate title if not already set
    await generateConversationTitle(conversationId, organizationId);

    if (sendMessage) {
      // Get recent messages for context
      const messages = await conversation.getMessages();
      const hasWarning = messages.some((m) => m.metadata?.isInactivityWarning === true);

      let closureMessage: string;
      if (hasWarning) {
        // User didn't respond to warning
        closureMessage = closureCopy(
          "inactivityClose",
          customerLanguage(messages, conversation),
          conversation.language,
          conversation.organization?.defaultLanguage,
        );
      } else {
        // No warning was sent (e.g., conversation was already inactive for too long)
        const recentMessages = messages
          .filter((m) => m.type === MessageType.CUSTOMER || m.type === MessageType.BOT_AGENT)
          .slice(-3);

        const conversationContext = recentMessages
          .map((m) => `${m.type === MessageType.CUSTOMER ? "Customer" : "Assistant"}: ${m.content}`)
          .join("\n");

        const prompt = await promptService.getPrompt(
          "conversation/closure-message",
          {
            conversationContext: fenceData(conversationContext),
            languageName: languageName(customerLanguage(messages, conversation)),
          },
          { conversationId: conversation.id, organizationId },
        );

        closureMessage = await llmService.invoke({
          caller: "inactivity-closure",
          prompt,
          // One-line sign-off; the alternative branch is a hardcoded string.
          tier: "easy",
          organizationId,
        });
      }

      // The LLM call took a while; the owner may have taken over meanwhile.
      const blockerAfterLlm = await recheckAiReply(conversationId);
      if (blockerAfterLlm) {
        log.debug({ blocker: blockerAfterLlm }, "Dropped inactivity close - AI may not reply");
        return;
      }

      // Add closure message
      const closure = {
        content: closureMessage.trim(),
        type: MessageType.BOT_AGENT,
        sender: "system",
        metadata: {
          reason: "inactivity_timeout",
          inactivity_duration_ms: timeSinceLastMessage,
        },
      };
      await conversation.addMessage(await checkReplyMedia(conversation, closure, log));
    }

    // Provisionally resolved. The repository records the close and the close
    // classifier moves it to "unresolved" if the AI had not answered (D1-3).
    await conversationRepository.update(conversationId, organizationId, {
      status: "resolved",
      ended_at: getUTCNow(),
      resolution_metadata: {
        resolved: false,
        confidence: 1.0,
        reason: sendMessage ? "inactivity_timeout" : "inactivity_timeout_silent",
      },
    });

    // Trigger hook for conversation resolved
    await hookManager.trigger("conversation.resolved", {
      organizationId,
      conversationId,
      metadata: {
        reason: sendMessage ? "inactivity_timeout" : "inactivity_timeout_silent",
        resolved: false,
      },
    });

    log.debug({ silent: !sendMessage }, "Closed inactive conversation");
  } catch (error) {
    log.error({ err: error }, "Error closing inactive conversation");
    throw error;
  }
}

/**
 * Check if a message indicates the user wants to close the conversation
 */
export async function checkForClosureIntent(
  conversationId: string,
  messageId: string,
): Promise<boolean> {
  try {
    const message = await messageRepository.findById(messageId);
    if (!message) {
      return false;
    }

    // Check if message has closure intent
    if (message.intent === "close_satisfied" || message.intent === "close_unsatisfied") {
      logger.debug(
        { conversationId, messageId, intent: message.intent },
        "Detected closure intent",
      );
      return true;
    }

    return false;
  } catch (error) {
    logger.error({ err: error, conversationId, messageId }, "Error checking closure intent");
    return false;
  }
}

/**
 * Validate if a conversation should actually be closed based on full context
 */
export async function validateConversationClosure(
  publicMessages: Message[],
  detectedIntent: string,
  hasActivePlaybook: boolean,
  conversationId?: string,
  organizationId?: string,
): Promise<{ shouldClose: boolean; reason: string }> {
  try {
    // Fast pass: Jev answers when it is sure either way, else the LLM decides.
    const fast = await shouldCloseConversation({
      transcript: publicMessages.map((m) => ({
        from: m.type === MessageType.CUSTOMER ? "customer" : "assistant",
        text: m.content ?? "",
      })),
      detectedIntent,
      hasActivePlaybook,
      organizationId,
    });
    if (fast) return fast;

    // Create conversation transcript for analysis
    const transcript = publicMessages
      .map((m) => {
        const role = m.type === MessageType.CUSTOMER ? "Customer" : "Agent";
        return `${role}: ${m.content}`;
      })
      .join("\n");

    const validationPrompt = await promptService.getPrompt(
      "conversation/closure-validation",
      {
        transcript: fenceData(transcript),
        detectedIntent,
        hasActivePlaybook,
      },
      { conversationId, organizationId },
    );

    const response = await llmService.invoke({
      caller: "closure-validation",
      prompt: validationPrompt,
      // A shouldClose boolean over a transcript. Medium rather than easy: getting
      // this wrong closes a live conversation.
      tier: "medium",
      organizationId,
      jsonSchema: {
        type: "object",
        properties: {
          shouldClose: { type: "boolean" },
          reason: { type: "string" },
        },
        required: ["shouldClose", "reason"],
        additionalProperties: false,
      },
    });

    return JSON.parse(response);
  } catch (error) {
    logger.error(
      { err: error, organizationId, conversationId },
      "Error validating conversation closure",
    );
    // Default to not closing on error
    return {
      shouldClose: false,
      reason: "Validation error - defaulting to keep conversation open",
    };
  }
}
