import { ConversationRepository } from "@server/repositories/conversation.repository";
import { Conversation } from "@server/database/entities/conversation.entity";
import type { Organization } from "@server/entities/organization.entity";
import { metrics } from "@server/lib/metrics";
import { withSpan } from "@server/lib/tracing";
import { config } from "@server/config/env";
import { runApprovalFollowUp, runConversation } from "./run";
import {
  generateConversationTitle,
  sendInactivityWarning,
  closeInactiveConversation,
} from "./conversation-utils";
import { hookManager } from "@server/services/hooks/hook-manager";
import { recheckAiReply } from "./reply-guard";
import { createLogger } from "@server/lib/logger";
import {
  WEB_INACTIVITY,
  orgCloseMinutes,
  resolveInactivityThresholds,
  type InactivityTiming,
} from "@server/lib/inactivity-timing";

const logger = createLogger("orchestrator");

export class Orchestrator {
  private conversationRepository: ConversationRepository;

  constructor() {
    this.conversationRepository = new ConversationRepository();
  }

  async loop() {
    try {
      const conversations = await this.getOpenConversations();

      const processPromises = conversations.map(async (conversation) => {
        try {
          await this.processConversation(conversation.id);
        } catch (error) {
          logger.error(
            {
              err: error,
              conversationId: conversation.id,
              organizationId: conversation.organization_id,
            },
            "Error processing conversation",
          );
        }
      });

      await Promise.allSettled(processPromises);
    } catch (error) {
      logger.error({ err: error }, "Error in orchestrator loop");
    }
  }

  async processConversation(conversationId: string) {
    const startedAt = Date.now();
    try {
      await withSpan("orchestrator turn", { "hay.layer": "turn" }, () =>
        runConversation(conversationId),
      );
      metrics.replyTurnSeconds.observe({ outcome: "ok" }, (Date.now() - startedAt) / 1000);
    } catch (error) {
      metrics.replyTurnSeconds.observe({ outcome: "error" }, (Date.now() - startedAt) / 1000);
      logger.error({ err: error, conversationId }, "Error processing conversation");
      throw error;
    }
  }

  /** One AI turn after a person decided on a held action (D4-5). */
  async processApprovalDecision(conversationId: string) {
    await runApprovalFollowUp(conversationId);
  }

  async checkInactivity(): Promise<void> {
    try {
      logger.debug("Starting inactivity check across all organizations");

      // Get all open conversations across all organizations
      const openConversations = await this.conversationRepository.findAllOpenConversations();

      if (openConversations.length === 0) {
        logger.debug("No open conversations found");
        return;
      }

      logger.debug(`Found ${openConversations.length} open conversations to check`);

      // A shopper waiting on a quick check with the team (D19) gets the
      // check's own updates, not inactivity nudges or a close.
      const { teamQuestionService } =
        await import("@server/services/team-questions/team-question.service");
      const waitingOnTeam = await teamQuestionService.conversationIdsWithOpenQuestion();

      const now = new Date();
      // Thresholds depend on the channel: webchat's are core's, any other
      // channel's come from the manifest of the plugin that handles it.
      const { pluginManagerService } = await import("@server/services/plugin-manager.service");
      const timingByChannel = new Map<string, InactivityTiming | undefined>();
      const channelTiming = async (organizationId: string, channel: string) => {
        if (channel === "web") return WEB_INACTIVITY;
        const key = `${organizationId}:${channel}`;
        if (!timingByChannel.has(key)) {
          const pluginId = await pluginManagerService.findPluginIdByChannel(
            organizationId,
            channel,
          );
          timingByChannel.set(
            key,
            pluginId ? pluginManagerService.getChannelInactivity(pluginId) : undefined,
          );
        }
        return timingByChannel.get(key);
      };
      // The organization's own close time per channel, when it set one.
      const { organizationService } = await import("@server/services/organization.service");
      const settingsByOrg = new Map<string, Promise<Organization["settings"]>>();
      const orgSettings = (organizationId: string) => {
        if (!settingsByOrg.has(organizationId)) {
          settingsByOrg.set(
            organizationId,
            organizationService.findOne(organizationId).then((org) => org?.settings),
          );
        }
        return settingsByOrg.get(organizationId)!;
      };

      for (const conversation of openConversations) {
        const log = logger.child({
          organizationId: conversation.organization_id,
          conversationId: conversation.id,
        });
        try {
          if (waitingOnTeam.has(conversation.id)) {
            log.debug("Skipping inactivity check - quick check with the team open");
            continue;
          }

          const {
            warningMs: warningThreshold,
            closeMs: inactivityThreshold,
            silentCloseMs: silentCloseThreshold,
          } = resolveInactivityThresholds(
            await channelTiming(conversation.organization_id, conversation.channel),
            config.conversation.inactivityInterval,
            orgCloseMinutes(await orgSettings(conversation.organization_id), conversation.channel),
          );

          // A channel reply window (WhatsApp's 24 h) that has closed refuses the
          // warning and the sign-off, so those are skipped and the close is silent.
          const replyWindowClosed =
            !!conversation.reply_window_expires_at &&
            new Date(conversation.reply_window_expires_at).getTime() <= now.getTime();

          // Get the last message in the conversation
          const messages = await conversation.getMessages();

          if (messages.length === 0) {
            log.debug("Conversation has no messages, skipping");
            continue;
          }

          // Find the last user message (ignore system messages)
          const lastUserMessage = messages
            .filter((m) => m.type === "Customer")
            .sort((a, b) => b.created_at.getTime() - a.created_at.getTime())[0];

          if (!lastUserMessage) {
            // Check if conversation is old enough to delete (created more than 2x timeout ago)
            const conversationAge = now.getTime() - new Date(conversation.created_at).getTime();
            if (conversationAge > silentCloseThreshold) {
              log.debug(
                { conversationAge, silentCloseThreshold },
                "Deleting empty conversation past silent close threshold",
              );
              await this.conversationRepository.delete(
                conversation.id,
                conversation.organization_id,
              );
              log.debug("Deleted conversation and associated messages");
            } else {
              log.debug("Conversation has no user messages, skipping");
            }
            continue;
          }

          // Nudges and closes stop while a human holds the conversation (taken
          // over or assigned) or the agent or organization is paused. A row can
          // be "open" and assigned: a shopper message on a taken-over chat with
          // no human reply yet flips it back to open.
          const blocker = await recheckAiReply(conversation.id);
          if (blocker) {
            log.debug({ blocker }, "Skipping inactivity check - AI may not reply");
            continue;
          }

          const lastMessageTime = new Date(lastUserMessage.created_at);
          const timeSinceLastMessage = now.getTime() - lastMessageTime.getTime();

          // Check if conversation is already closed (resolved or closed status)
          if (conversation.status === "resolved" || conversation.status === "closed") {
            // Just rename the conversation if needed
            await generateConversationTitle(conversation.id, conversation.organization_id);
            continue;
          }

          // Check for different timeout scenarios
          if (timeSinceLastMessage > silentCloseThreshold) {
            // 2x timeout: Close silently without sending a message
            log.debug(
              { timeSinceLastMessage, silentCloseThreshold },
              "Conversation exceeded silent close threshold, closing silently",
            );
            await closeInactiveConversation(
              conversation.id,
              conversation.organization_id,
              timeSinceLastMessage,
              false, // Don't send message
            );
          } else if (timeSinceLastMessage > inactivityThreshold) {
            // Full timeout: Check if we already sent a warning
            const hasWarning = messages.some((m) => m.metadata?.isInactivityWarning === true);

            if (hasWarning) {
              // Warning was sent but no response, close the conversation
              log.debug("Conversation didn't respond to warning, closing");
              await closeInactiveConversation(
                conversation.id,
                conversation.organization_id,
                timeSinceLastMessage,
                !replyWindowClosed, // Send closure message unless the channel would refuse it
              );
            } else {
              // No warning sent yet but past full timeout, close with message
              log.debug("Conversation exceeded timeout without warning, closing with message");
              await closeInactiveConversation(
                conversation.id,
                conversation.organization_id,
                timeSinceLastMessage,
                !replyWindowClosed, // Send closure message unless the channel would refuse it
              );
            }
          } else if (warningThreshold !== null && timeSinceLastMessage > warningThreshold) {
            // Half timeout: Send warning if not already sent
            const hasWarning = messages.some((m) => m.metadata?.isInactivityWarning === true);

            if (!hasWarning && !replyWindowClosed) {
              log.debug(
                { timeSinceLastMessage, warningThreshold },
                "Conversation reached warning threshold, sending warning",
              );
              // No re-queue after the nudge: a customer reply enqueues the run itself,
              // and running now re-answers the last customer message (185 of 202
              // warnings in prod were followed by a repeated bot reply).
              await sendInactivityWarning(conversation.id, conversation.organization_id);
            }
          }

          // Check if the last message has closure intent
          if (
            lastUserMessage.intent === "close_satisfied" ||
            lastUserMessage.intent === "close_unsatisfied"
          ) {
            // Validate closure with full conversation context
            const publicMessages = await conversation.getPublicMessages();
            const { validateConversationClosure } = await import("./conversation-utils");
            const closureValidation = await validateConversationClosure(
              publicMessages,
              lastUserMessage.intent,
              conversation.playbook_id !== null,
              conversation.id,
              conversation.organization_id,
            );

            if (closureValidation.shouldClose) {
              log.debug(
                {
                  intent: lastUserMessage.intent,
                  reason: closureValidation.reason,
                },
                "Conversation has validated closure intent, closing",
              );
              await this.conversationRepository.update(
                conversation.id,
                conversation.organization_id,
                {
                  // Unhappy closes are not resolutions (D5-5).
                  status:
                    lastUserMessage.intent === "close_unsatisfied" ? "unresolved" : "resolved",
                  ended_at: now,
                  resolution_metadata: {
                    resolved: lastUserMessage.intent === "close_satisfied",
                    confidence: 1.0,
                    reason: `user_indicated_${lastUserMessage.intent}`,
                  },
                },
              );

              // Trigger hook for conversation resolved
              await hookManager.trigger("conversation.resolved", {
                organizationId: conversation.organization_id,
                conversationId: conversation.id,
                metadata: {
                  reason: `user_indicated_${lastUserMessage.intent}`,
                  resolved: lastUserMessage.intent === "close_satisfied",
                },
              });

              // Generate title for closed conversation
              await generateConversationTitle(conversation.id, conversation.organization_id);
            } else {
              log.debug(
                { reason: closureValidation.reason },
                "Conversation has closure intent but validation failed, keeping open",
              );
            }
          }
        } catch (error) {
          log.error({ err: error }, "Error checking conversation inactivity");
          // Continue with other conversations
        }
      }

      logger.debug("Inactivity check completed");
    } catch (error) {
      logger.error({ err: error }, "Error in checkInactivity");
    }
  }

  private async getOpenConversations(): Promise<Conversation[]> {
    return await this.conversationRepository.getAvailableForProcessing();
  }
}
