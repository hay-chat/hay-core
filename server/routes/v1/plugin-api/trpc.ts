import { router } from "@server/trpc";
import { pluginApiProcedure } from "@server/trpc/middleware/plugin-auth";
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { toClientError } from "@server/trpc/client-error";
import { CustomerRepository } from "@server/repositories/customer.repository";
import { ConversationRepository } from "@server/repositories/conversation.repository";
import { MessageRepository } from "@server/repositories/message.repository";
import { pluginInstanceRepository } from "@server/repositories/plugin-instance.repository";
import { pluginWebhookRouteRepository } from "@server/repositories/plugin-webhook-route.repository";
import {
  MessageType,
  type MessageAttachment,
  type MessageProviderError,
  type MessageProviderStatus,
} from "@server/database/entities/message.entity";
import { mcpRegistryService } from "@server/services/mcp-registry.service";
import { redisService } from "@server/services/redis.service";
import {
  CONVERSATION_MEDIA_FOLDER,
  storageService,
  UploadRejectedError,
} from "@server/services/storage.service";
import { cleanFilename } from "@server/services/webchat/widget-attachments";
import { transcriptionService } from "@server/services/transcription.service";
import { oauthService } from "@server/services/oauth.service";
import { randomUUID } from "crypto";
import { productSyncService } from "@server/services/product-sync.service";
import { PluginStateLimitError, pluginStateService } from "@server/services/plugin-state.service";
import { ProductStatus } from "@server/entities/product.entity";
import { VariantAvailability } from "@server/entities/product-variant.entity";
import type { CanonicalProduct } from "@server/types/canonical-product";
import type {
  PluginInstanceConfig,
  LocalMCPServerConfig,
  RemoteMCPServerConfig,
} from "@server/types/plugin.types";
import { createLogger } from "@server/lib/logger";
import { fitsInBytes } from "@server/lib/validation/json-record";
import { validateUrlForSSRF } from "@server/utils/ssrf";
import { emailDomainService } from "@server/services/email-domains.service";
import { ReceivedEmailError, receivedEmailService } from "@server/services/received-email.service";
import { channelHealthService } from "@server/services/channel-health.service";
import type { Conversation } from "@server/database/entities/conversation.entity";
import { issueCredential } from "@server/services/plugin-credential.service";
import { providerPrivacyService } from "@server/services/provider-privacy.service";

// Channel names become keys of conversation.metadata, so they are kept
// lowercase: a plugin must not be able to write a core key such as `runKind`.
const channelNameSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9][a-z0-9_-]*$/, "Channel names are lowercase letters, digits, - and _");

const logger = createLogger("plugin-api-trpc");

// One exact hostname: no scheme, port, path or wildcard.
const storefrontDomainSchema = z
  .string()
  .trim()
  .toLowerCase()
  .max(253)
  .regex(/^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/, "Not a hostname");

/** Upper bound on one inbound message's text (a long email fits many times over). */
const MAX_INBOUND_CONTENT_LENGTH = 1_000_000;
const CUSTOMER_METADATA_MAX_BYTES = 65_536;

// How a provider names the data subject of a privacy request (privacy.*).
const privacySubjectSchema = z
  .object({
    externalIds: z.array(z.string().min(1).max(255)).max(10).optional(),
    emails: z.array(z.string().min(1).max(255)).max(10).optional(),
    phones: z.array(z.string().min(1).max(50)).max(10).optional(),
    // The provider's own request id, kept with the privacy request.
    reference: z.string().max(255).optional(),
  })
  .refine(
    (input) =>
      (input.externalIds?.length ?? 0) + (input.emails?.length ?? 0) + (input.phones?.length ?? 0) >
      0,
    "At least one identifier is required",
  );

/**
 * Auth configuration accepted for remote MCP servers.
 *
 * Mirrors the discriminated union validated by the `mcp.registerRemote` input
 * schema. The shared {@link RemoteMCPServerConfig} only models bearer/apiKey
 * auth, but this route also persists the OAuth2 variant, so the persisted
 * remote-server shape widens `auth` to the full schema-backed union.
 */
type RemoteMCPServerAuth =
  | { type: "bearer"; token: string }
  | { type: "apiKey"; apiKey: string }
  | {
      type: "oauth2";
      authorizationUrl: string;
      tokenUrl: string;
      scopes: string[];
      optionalScopes?: string[];
      pkce?: boolean;
      clientIdEnvVar: string;
      clientSecretEnvVar: string;
    };

/** Remote MCP server entry as persisted by `mcp.registerRemote`. */
type PersistedRemoteMCPServer = Omit<RemoteMCPServerConfig, "auth"> & {
  auth?: RemoteMCPServerAuth;
};

/** Plugin instance config with the persisted MCP server shapes used here. */
type MCPServersConfigState = {
  local?: LocalMCPServerConfig[];
  remote?: PersistedRemoteMCPServer[];
};

type PluginInstanceConfigState = Omit<PluginInstanceConfig, "mcpServers"> & {
  mcpServers?: MCPServersConfigState;
};

// Initialize repositories
const customerRepository = new CustomerRepository();
const conversationRepository = new ConversationRepository();
const messageRepository = new MessageRepository();

/**
 * Conversation metadata for a customer reached through an identity it took
 * over in a merge (D13-13): replies go to that identity, not the customer's
 * own external_id (which belongs to another channel).
 */
function recipientMetadata(
  customer: { external_id: string | null },
  identity: string,
): Record<string, unknown> {
  return customer.external_id !== identity ? { customerExternalId: identity } : {};
}

function receivedEmailTrpcError(error: unknown): unknown {
  if (!(error instanceof ReceivedEmailError)) return error;
  switch (error.kind) {
    case "not_found":
      return new TRPCError({ code: "NOT_FOUND", message: "Email not found" });
    case "unavailable":
      return new TRPCError({ code: "SERVICE_UNAVAILABLE", message: "Email provider unavailable" });
    case "not_configured":
      return new TRPCError({
        code: "PRECONDITION_FAILED",
        message: "Receiving email is not available",
      });
    default:
      return new TRPCError({
        code: "PRECONDITION_FAILED",
        message: "Email provider refused the request",
      });
  }
}

/**
 * Plugin API Router (tRPC)
 *
 * This router provides endpoints for plugins to interact with the Hay platform.
 * All endpoints require JWT authentication with plugin-api scope.
 * Access is controlled by capabilities declared in the plugin's JWT token.
 *
 * NOTE: This is a simplified initial implementation. Full message/conversation
 * management will be implemented in later phases.
 */
export const pluginApiTrpcRouter = router({
  /**
   * Messages Capability - Receive message from customer
   *
   * Creates/updates customer, finds/creates conversation, and adds customer message.
   * This is called by channel plugins when they receive an incoming message.
   *
   * NOTE: Simplified implementation - full conversation management coming in Phase 4
   */
  "messages.receive": pluginApiProcedure("messages.receive")
    .input(
      z.object({
        from: z.string().min(1, "from is required").max(512),
        content: z.string().max(MAX_INBOUND_CONTENT_LENGTH),
        channel: channelNameSchema,
        metadata: z.record(z.string(), z.any()).optional(),
        // Optional sender type — defaults to customer. "human_agent" is used when
        // an external system (e.g. Chatwoot) forwards a message written by a
        // human agent so Hay flips the conversation to human-took-over and the
        // orchestrator stops running.
        senderType: z.enum(["customer", "human_agent"]).optional(),
        // Optional provider-side conversation id (e.g. Chatwoot conversation id,
        // or an email thread's root Message-ID). Looked up first so threads the
        // provider already identified never merge into the customer's active
        // conversation; stored in conversation.metadata[channel].conversationId
        // so outbound delivery can reuse it without extra lookups.
        externalConversationId: z.string().max(998).optional(),
        // Optional Hay conversation id the plugin recovered from its own
        // outbound message (e.g. an email reply-to token). Wins over every
        // other lookup when it belongs to this org and channel.
        conversationId: z.string().uuid().optional(),
        // Optional title for a newly created conversation (e.g. email subject).
        title: z.string().max(255).optional(),
        // D13-2: when the channel stops accepting free-form replies, counted from
        // this inbound message (WhatsApp: its timestamp + 24 h). Only customer
        // messages open a window; the latest one wins.
        replyWindowExpiresAt: z.string().datetime({ offset: true }).optional(),
        // Park the conversation for a human instead of letting the AI answer
        // (e.g. a DMARC-failing email or a reply that shows a human already
        // answered outside Hay). The message is stored; the conversation goes
        // to pending-human so it shows under "Needs attention".
        holdForHuman: z.boolean().optional(),
        // Media already uploaded to Hay storage (see `media.upload`). Attachment-only
        // messages pass an empty `content`.
        attachments: z
          .array(
            z.object({
              id: z.string().optional(),
              name: z.string(),
              url: z.string().url(),
              type: z.string(),
              size: z.number().int().nonnegative(),
            }),
          )
          .max(10)
          .optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const { from, content, channel, metadata, externalConversationId, title } = input;
      const attachments: MessageAttachment[] | undefined = input.attachments?.map((attachment) => ({
        ...attachment,
        id: attachment.id ?? randomUUID(),
      }));
      const senderType = input.senderType ?? "customer";
      const organizationId = ctx.pluginAuth.organizationId;
      // Set once this call holds the provider message id, so a failure can give it back.
      let claimedMessageId: string | undefined;

      try {
        // An echo of a message Hay.chat itself sent (the provider id was stored
        // at delivery) is not a human reply: never store it twice and never let
        // it take the conversation away from the AI (D13-8, D11-11).
        if (senderType === "human_agent" && typeof metadata?.mid === "string" && metadata.mid) {
          const ownSend = await messageRepository.findByProviderMessageIdAndOrganization(
            metadata.mid,
            organizationId,
          );
          if (ownSend) {
            return {
              messageId: null,
              conversationId: ownSend.conversation_id,
              processed: false,
              deduped: true,
            };
          }
        }

        // Find or create customer
        let customer = await customerRepository.findByExternalId(from, organizationId);

        if (!customer) {
          customer = await customerRepository.create({
            organization_id: organizationId,
            external_id: from,
            name: metadata?.profileName as string | undefined,
            // Only store a real phone number / email if the channel provides one.
            // `from` is a channel-scoped identity (e.g. "instagram:<psid>") and
            // belongs in external_id, never the phone or email field.
            phone: (metadata?.phone as string | undefined) ?? undefined,
            email: (metadata?.email as string | undefined) ?? undefined,
            external_metadata: {
              [channel]: {
                id: from,
                firstSeenAt: new Date(),
                ...metadata,
              },
            },
          });
        } else {
          // Update customer metadata with latest info from the channel
          // Also backfill name/phone if they weren't set before
          const updates: Record<string, unknown> = {};

          if (!customer.name && metadata?.profileName) {
            updates.name = metadata.profileName;
          }
          if (!customer.phone && metadata?.phone) {
            updates.phone = metadata.phone as string;
          }
          if (!customer.email && metadata?.email) {
            updates.email = metadata.email as string;
          }
          if (metadata) {
            updates.external_metadata = {
              ...customer.external_metadata,
              [channel]: {
                ...((customer.external_metadata?.[channel] as Record<string, unknown>) ?? {}),
                id: from,
                ...metadata,
              },
            };
          }

          if (Object.keys(updates).length > 0) {
            await customerRepository.update(customer.id, organizationId, updates);
          }
        }

        const holdForHuman = !!input.holdForHuman;

        // Resolve the conversation: a Hay id the plugin recovered from its own
        // outbound message wins, then the provider-side thread id. Both must
        // belong to this customer — the Hay id travels in every outbound email
        // (Reply-To token), so a third party who was forwarded one must not be
        // able to inject into the shopper's thread. Plugins that pass neither
        // fall back to the customer's active conversation on this channel; a
        // plugin that does pass an external thread id and misses means a new
        // thread (one customer, many threads). A resolved thread found by id
        // or external id is reopened by addMessage below.
        let conversation: Conversation | null = null;
        if (input.conversationId) {
          const byId = await conversationRepository.findByIdAndOrganization(
            input.conversationId,
            organizationId,
          );
          conversation =
            byId && byId.channel === channel && byId.customer_id === customer.id && !byId.deleted_at
              ? byId
              : null;
        }
        if (!conversation && externalConversationId) {
          const byExternalId = await conversationRepository.findByExternalConversationId(
            channel,
            externalConversationId,
            organizationId,
          );
          conversation = byExternalId?.customer_id === customer.id ? byExternalId : null;
        }
        if (!conversation && !externalConversationId) {
          conversation = await conversationRepository.findActiveByCustomerAndChannel(
            customer,
            from,
            channel,
            organizationId,
          );
        }

        // Seed channel-specific metadata on brand-new conversations so outbound
        // delivery can look up provider-side IDs (e.g. Chatwoot conversation id)
        // without a second round-trip.
        const channelMetadata: Record<string, unknown> = {
          ...(externalConversationId ? { conversationId: externalConversationId } : {}),
        };

        if (!conversation) {
          const metadata: Record<string, unknown> = {
            ...(Object.keys(channelMetadata).length ? { [channel]: channelMetadata } : {}),
            ...recipientMetadata(customer, from),
          };
          conversation = await conversationRepository.create({
            organization_id: organizationId,
            customer_id: customer.id,
            channel,
            status: "open",
            title: title ?? "",
            metadata: Object.keys(metadata).length ? metadata : null,
          });
        } else if (externalConversationId) {
          // Conversation already exists — store the externalConversationId if
          // none is recorded yet. An existing value is the thread root and is
          // never replaced: a reply that only references our own message would
          // otherwise detach the thread from its first message. We intentionally
          // do not broadcast this metadata-only change because it's internal state.
          const existing = conversation.metadata ?? {};
          const existingChannel = (existing[channel] ?? {}) as Record<string, unknown>;
          if (existingChannel.conversationId === undefined) {
            const merged = {
              ...existing,
              [channel]: { ...existingChannel, ...channelMetadata },
            };
            await conversationRepository.updateById(conversation.id, { metadata: merged });
            conversation.metadata = merged;
          }
        }

        // Determine Hay MessageType based on whether the forwarded message came
        // from the customer or from a human agent on the external system.
        const messageType =
          senderType === "human_agent" ? MessageType.HUMAN_AGENT : MessageType.CUSTOMER;

        // Tag human-agent messages that originated from the external channel
        // so the ChannelDeliveryService does not echo them back to the same
        // channel (which would produce a feedback loop — the agent's own reply
        // getting re-sent to themselves).
        const enrichedMetadata =
          senderType === "human_agent" ? { ...(metadata ?? {}), externalOrigin: true } : metadata;

        // Inbound idempotency: providers may redeliver the same message (e.g.
        // Meta retries unacked webhooks). When a plugin passes a provider-side
        // message id in metadata.mid, claim it atomically with Redis SETNX. If
        // the key already exists this is a duplicate — short-circuit without
        // creating a second message. Channels that don't pass `mid` skip dedupe.
        const providerMessageId =
          typeof metadata?.mid === "string" && metadata.mid.length > 0 ? metadata.mid : undefined;

        if (providerMessageId) {
          const claimed = await claimProviderMessage(organizationId, channel, providerMessageId);
          if (!claimed) {
            logger.debug(
              { organizationId, channel, mid: providerMessageId },
              "Duplicate inbound message ignored (mid already seen)",
            );
            return {
              messageId: null,
              conversationId: conversation.id,
              processed: false,
              deduped: true,
            };
          }
          claimedMessageId = providerMessageId;
        }

        if (input.replyWindowExpiresAt && senderType === "customer") {
          const expiresAt = new Date(input.replyWindowExpiresAt);
          const current = conversation.reply_window_expires_at;
          if (!current || new Date(current).getTime() < expiresAt.getTime()) {
            await conversationRepository.updateById(conversation.id, {
              reply_window_expires_at: expiresAt,
            });
            conversation.reply_window_expires_at = expiresAt;
          }
        }

        const message = await conversation.addMessage({
          content,
          type: messageType,
          metadata: enrichedMetadata,
          attachments,
          providerMessageId,
        });

        // When a human agent replies on the external system, flip Hay's
        // conversation to "human-took-over" so the orchestrator skips it.
        // Mirrors the dashboard takeover path.
        if (
          senderType === "human_agent" &&
          conversation.status !== "human-took-over" &&
          conversation.status !== "resolved" &&
          conversation.status !== "unresolved" &&
          conversation.status !== "closed"
        ) {
          await conversationRepository.update(conversation.id, organizationId, {
            status: "human-took-over",
            needs_processing: false,
          });
        } else if (
          holdForHuman &&
          senderType === "customer" &&
          conversation.status !== "human-took-over"
        ) {
          // addMessage just reopened the conversation and queued it for the
          // orchestrator; park it for a human instead.
          await conversationRepository.update(conversation.id, organizationId, {
            status: "pending-human",
            needs_processing: false,
          });
        }

        return {
          messageId: message.id as string | null,
          conversationId: conversation.id,
          processed: true,
          deduped: false,
        };
      } catch (error) {
        // Not stored: let the provider's retry through instead of dropping it as a duplicate.
        if (claimedMessageId) {
          await releaseProviderMessage(organizationId, channel, claimedMessageId);
        }
        logger.error({ err: error }, "messages.receive error");
        throw toClientError(error, "INTERNAL_SERVER_ERROR", "Failed to process message");
      }
    }),

  /**
   * Messages Capability - Send message to customer
   *
   * Adds message to conversation and triggers delivery.
   * The actual sending is delegated back to the plugin's sendMessage method.
   *
   * NOTE: Simplified implementation - full conversation management coming in Phase 4
   */
  "messages.send": pluginApiProcedure("messages.send")
    .input(
      z.object({
        to: z.string().min(1, "to is required"),
        content: z.string().min(1, "content is required"),
        channel: channelNameSchema,
        conversationId: z.string().uuid().optional(),
        metadata: z.record(z.string(), z.any()).optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const { to, content, channel, conversationId, metadata } = input;
      const organizationId = ctx.pluginAuth.organizationId;

      try {
        let conversation;

        if (conversationId) {
          // Use existing conversation
          conversation = await conversationRepository.findByIdAndOrganization(
            conversationId,
            organizationId,
          );

          if (!conversation) {
            throw new TRPCError({
              code: "NOT_FOUND",
              message: "Conversation not found",
            });
          }
        } else {
          // Find or create customer and conversation
          let customer = await customerRepository.findByExternalId(to, organizationId);

          if (!customer) {
            customer = await customerRepository.create({
              organization_id: organizationId,
              external_id: to,
              external_metadata: {
                [channel]: {
                  id: to,
                  firstSeenAt: new Date(),
                },
              },
            });
          }

          // Find active conversation or create a new one
          conversation = await conversationRepository.findActiveByCustomerAndChannel(
            customer,
            to,
            channel,
            organizationId,
          );

          if (!conversation) {
            const metadata = recipientMetadata(customer, to);
            conversation = await conversationRepository.create({
              organization_id: organizationId,
              customer_id: customer.id,
              channel,
              status: "open",
              title: "",
              metadata: Object.keys(metadata).length ? metadata : null,
            });
          }
        }

        // Add agent message
        const message = await messageRepository.create({
          conversation_id: conversation.id,
          content,
          type: MessageType.BOT_AGENT,
          metadata,
        });

        return {
          messageId: message.id,
          conversationId: conversation.id,
          timestamp: message.created_at,
        };
      } catch (error) {
        logger.error({ err: error }, "messages.send error");
        throw toClientError(error, "INTERNAL_SERVER_ERROR", "Failed to send message");
      }
    }),

  /**
   * Messages Capability - Provider delivery status for an outbound message.
   *
   * Channel plugins call this from their status webhooks (e.g. Meta WhatsApp
   * sent/delivered/read/failed). The message is matched by the provider's
   * message id stored at delivery time. Statuses are monotonic
   * (sent < delivered < read) and never downgraded; `failed` always applies.
   *
   * Not-found is a soft result, not an error: the provider's `sent` status can
   * race the /deliver response that stores the provider id.
   */
  "messages.updateStatus": pluginApiProcedure("messages.updateStatus")
    .input(
      z.object({
        providerMessageId: z.string().min(1),
        status: z.enum(["sent", "delivered", "read", "failed"]),
        error: z
          .object({
            code: z.union([z.string(), z.number()]).optional(),
            title: z.string().optional(),
            message: z.string().optional(),
          })
          .optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const organizationId = ctx.pluginAuth.organizationId;
      const message = await messageRepository.findByProviderMessageIdAndOrganization(
        input.providerMessageId,
        organizationId,
      );

      if (!message) {
        return { updated: false, reason: "message_not_found" as const };
      }

      const current = message.providerStatus;
      const isFailure = input.status === "failed";
      if (
        !isFailure &&
        current !== null &&
        PROVIDER_STATUS_RANK[current] >= PROVIDER_STATUS_RANK[input.status]
      ) {
        return { updated: false, reason: "status_not_newer" as const };
      }

      const providerError: MessageProviderError | null = isFailure ? (input.error ?? {}) : null;

      await messageRepository.update(message.id, {
        providerStatus: input.status,
        providerError,
      });

      if (isFailure) {
        // Best effort: a health check problem never fails the status update.
        void (async () => {
          const conversation = await conversationRepository.findById(message.conversation_id);
          if (conversation) {
            await channelHealthService.recordDeliveryFailure(organizationId, conversation.channel);
          }
        })().catch((error: unknown) => {
          logger.warn({ err: error, messageId: message.id }, "Channel health check failed");
        });
      }

      // Status-only event: never `message_received`, which channel-delivery
      // would treat as a new outbound message and re-deliver.
      try {
        // Skipped while Redis is down: a queued publish would stall the worker's call.
        if (!redisService.isConnected()) throw new Error("Redis unavailable");
        await redisService.publish("websocket:events", {
          type: "message_status_updated",
          organizationId,
          payload: {
            conversationId: message.conversation_id,
            messageId: message.id,
            providerStatus: input.status,
            providerError,
          },
        });
      } catch (error) {
        logger.warn({ err: error, messageId: message.id }, "Failed to publish status update");
      }

      return { updated: true as const };
    }),

  /**
   * Messages Capability - Upload media received from a channel.
   *
   * Plugins download provider media (e.g. Meta's short-lived media URLs) and
   * push the bytes here so the message's attachment points at Hay storage.
   * Returns the attachment shape expected by `messages.receive`.
   *
   * With `transcribe` on audio, also returns `transcript` (speech-to-text).
   * Transcription is best effort: absent when unavailable, never fails the upload.
   */
  "media.upload": pluginApiProcedure("media.upload")
    .input(
      z.object({
        data: z.string().min(1),
        mimeType: z.string().min(1),
        filename: z.string().min(1).max(255),
        transcribe: z.boolean().optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const buffer = decodeBase64(input.data);
      if (!buffer) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Invalid base64 payload" });
      }

      const organizationId = ctx.pluginAuth.organizationId;
      const filename = cleanFilename(input.filename, input.mimeType);
      let stored: Awaited<ReturnType<typeof storageService.upload>>;
      try {
        stored = await storageService.upload({
          buffer,
          originalName: filename,
          mimeType: input.mimeType,
          folder: CONVERSATION_MEDIA_FOLDER,
          organizationId,
        });
      } catch (error) {
        // Disallowed, mislabelled or oversized content is the caller's mistake.
        if (error instanceof UploadRejectedError) {
          throw new TRPCError({ code: "BAD_REQUEST", message: error.message });
        }
        throw toClientError(error, "INTERNAL_SERVER_ERROR", "Upload failed");
      }

      // Type and size of what was stored: the type comes from the file's content
      // and images are re-encoded, so both may differ from the plugin's input.
      const attachment = {
        id: stored.upload.id,
        name: filename,
        url: stored.url,
        type: stored.upload.mimeType,
        size: Number(stored.upload.size),
      };

      if (!input.transcribe || !attachment.type.startsWith("audio/")) {
        return attachment;
      }

      const transcript = await transcriptionService.transcribe({
        buffer,
        mimeType: attachment.type,
        filename,
        organizationId,
      });
      return transcript ? { ...attachment, transcript } : attachment;
    }),

  /**
   * Messages Capability - Report that the provider revoked this plugin's credentials.
   *
   * Channel plugins call this when the provider signals the connection is gone
   * (e.g. app uninstalled, token invalidated); `auth` plugins call it when the
   * provider asks them to forget the store (e.g. an LGPD store/redact). Core
   * disconnects the instance after responding, because the revoke stops the
   * calling worker. Only channels raise a channel-health alert.
   */
  "connection.revoke": pluginApiProcedure("connection.revoke")
    .input(z.object({ reason: z.string().min(1).max(200) }))
    .mutation(({ input, ctx }) => {
      const isChannel = ctx.pluginAuth.capabilities.includes("messages");

      const { organizationId, pluginId } = ctx.pluginAuth;
      logger.warn(
        { organizationId, pluginId, reason: input.reason },
        "Plugin reported revoked connection",
      );
      scheduleConnectionRevoke(organizationId, pluginId);
      if (!isChannel) return { revoked: true as const };
      void channelHealthService
        .markFailing(organizationId, pluginId, "token_revoked", input.reason)
        .catch((error: unknown) => {
          logger.error({ err: error, organizationId, pluginId }, "Channel health update failed");
        });

      return { revoked: true as const };
    }),

  /**
   * Report the channel's own health (D13-11), e.g. the provider lowered the
   * account's quality rating. "failing" alerts the org's owners and admins
   * (throttled); "ok" clears a failure the plugin reported. Core-detected
   * failures (failed deliveries, revoked connection) are cleared by core.
   */
  "channel.reportHealth": pluginApiProcedure("channel.reportHealth")
    .input(
      z.object({
        status: z.enum(["ok", "failing"]),
        detail: z.string().max(200).optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const { organizationId, pluginId } = ctx.pluginAuth;
      if (input.status === "failing") {
        await channelHealthService.markFailing(
          organizationId,
          pluginId,
          "quality_drop",
          input.detail,
        );
      } else {
        await channelHealthService.markOk(organizationId, pluginId, ["quality_drop"]);
      }
      return { ok: true as const };
    }),

  /**
   * The organization's verified custom sending domain (D13-9), or null. Email
   * plugins send From the merchant's own address only when its domain matches;
   * the platform address stays the default.
   */
  "email.sendingDomain": pluginApiProcedure("email.sendingDomain").query(async ({ ctx }) => {
    return { domain: await emailDomainService.verifiedDomain(ctx.pluginAuth.organizationId) };
  }),

  /**
   * A received email (body, headers, attachment metadata) fetched from the
   * email provider with the platform key, which workers never hold. Only the
   * organization the email was addressed to can read it.
   * NOT_FOUND is final; SERVICE_UNAVAILABLE means the provider could not
   * answer yet and the call is worth retrying.
   */
  "email.receivedMessage": pluginApiProcedure("email.receivedMessage")
    .input(z.object({ emailId: z.string().min(1).max(128) }))
    .query(async ({ input, ctx }) => {
      const { organizationId, pluginId } = ctx.pluginAuth;
      try {
        return await receivedEmailService.get(input.emailId, pluginId, organizationId);
      } catch (error) {
        throw receivedEmailTrpcError(error);
      }
    }),

  /** Attachment list (signed download URLs) of a received email; same scope as email.receivedMessage. */
  "email.receivedAttachments": pluginApiProcedure("email.receivedAttachments")
    .input(z.object({ emailId: z.string().min(1).max(128) }))
    .query(async ({ input, ctx }) => {
      const { organizationId, pluginId } = ctx.pluginAuth;
      try {
        return {
          attachments: await receivedEmailService.listAttachments(
            input.emailId,
            pluginId,
            organizationId,
          ),
        };
      } catch (error) {
        throw receivedEmailTrpcError(error);
      }
    }),

  /**
   * Replace the shared-webhook routing keys owned by the calling plugin instance.
   *
   * OAuth connections get their keys from `onConnected`. Connections configured
   * without OAuth (WhatsApp manual mode with a pasted token) register them here
   * once the plugin has confirmed its credentials can access those provider
   * accounts. An empty list removes the instance's keys. A key another
   * organization holds while its instance is enabled is refused with CONFLICT.
   */
  "webhooks.setRoutingKeys": pluginApiProcedure("webhooks.setRoutingKeys")
    .input(z.object({ routingKeys: z.array(z.string().min(1).max(256)).max(20) }))
    .mutation(async ({ input, ctx }) => {
      const { organizationId, pluginId } = ctx.pluginAuth;
      const instance = await pluginInstanceRepository.findByOrgAndPlugin(organizationId, pluginId);
      if (!instance) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Plugin instance not found" });
      }

      const routingKeys = [...new Set(input.routingKeys)];
      const { conflicts } = await pluginWebhookRouteRepository.claimRoutes(
        pluginId,
        organizationId,
        instance.id,
        routingKeys,
      );
      if (conflicts.length > 0) {
        logger.error(
          { organizationId, pluginId, conflicts },
          "Plugin claimed webhook routing keys held by another organization",
        );
        throw new TRPCError({
          code: "CONFLICT",
          message: "A routing key is already connected to another organization",
        });
      }

      logger.info(
        { organizationId, pluginId, routingKeyCount: routingKeys.length },
        "Plugin replaced its webhook routing keys",
      );
      return { routingKeyCount: routingKeys.length };
    }),

  /**
   * Conversations Capability - Update status by external conversation id.
   *
   * Used by channel plugins to reflect lifecycle changes that happen on the
   * external system (e.g. a Chatwoot agent resolves / reopens a ticket) back
   * into Hay. Looks up the Hay conversation via metadata[channel].conversationId.
   */
  "conversations.updateStatusByExternalId": pluginApiProcedure(
    "conversations.updateStatusByExternalId",
  )
    .input(
      z.object({
        channel: channelNameSchema,
        externalConversationId: z.string().min(1),
        // Not "awaiting-approval": only the approval hold sets that.
        status: z.enum(["open", "pending-human", "human-took-over", "resolved", "closed"]),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const organizationId = ctx.pluginAuth.organizationId;
      const conversation = await conversationRepository.findByExternalConversationId(
        input.channel,
        input.externalConversationId,
        organizationId,
      );

      if (!conversation) {
        return { updated: false, reason: "conversation_not_found" as const };
      }

      if (conversation.status === input.status) {
        return { updated: false, reason: "already_in_status" as const };
      }

      await conversationRepository.update(conversation.id, organizationId, {
        status: input.status,
        needs_processing: input.status === "open" ? conversation.needs_processing : false,
      });

      return { updated: true, conversationId: conversation.id };
    }),

  /**
   * Messages Capability - Get messages by conversation
   */
  "messages.getByConversation": pluginApiProcedure("messages.getByConversation")
    .input(z.object({ conversationId: z.string().uuid() }))
    .query(async ({ input, ctx }) => {
      const organizationId = ctx.pluginAuth.organizationId;

      const conversation = await conversationRepository.findByIdAndOrganization(
        input.conversationId,
        organizationId,
      );

      if (!conversation) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Conversation not found",
        });
      }

      return conversation.messages || [];
    }),

  /**
   * Customers Capability - Get customer by ID
   */
  "customers.get": pluginApiProcedure("customers.get")
    .input(z.object({ customerId: z.string().uuid() }))
    .query(async ({ input, ctx }) => {
      const organizationId = ctx.pluginAuth.organizationId;

      const customer = await customerRepository.findByIdAndOrganization(
        input.customerId,
        organizationId,
      );

      return customer || null;
    }),

  /**
   * Customers Capability - Find customer by external ID
   */
  "customers.findByExternalId": pluginApiProcedure("customers.findByExternalId")
    .input(
      z.object({
        externalId: z.string(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const organizationId = ctx.pluginAuth.organizationId;

      const customer = await customerRepository.findByExternalId(input.externalId, organizationId);

      return customer || null;
    }),

  /**
   * Customers Capability - Create or update customer
   */
  "customers.upsert": pluginApiProcedure("customers.upsert")
    .input(
      z.object({
        externalId: z.string().min(1).max(255),
        channel: z.string().min(1).max(64),
        email: z.string().email().max(320).optional(),
        phone: z.string().max(64).optional(),
        name: z.string().max(255).optional(),
        metadata: z
          .record(z.string(), z.any())
          .refine((value) => fitsInBytes(value, CUSTOMER_METADATA_MAX_BYTES), {
            message: "Metadata is too large",
          })
          .optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const { externalId, channel, email, phone, name, metadata } = input;
      const organizationId = ctx.pluginAuth.organizationId;

      // Find existing customer
      const existing = await customerRepository.findByExternalId(externalId, organizationId);

      if (existing) {
        // Update existing customer
        const updated = await customerRepository.update(existing.id, organizationId, {
          email: email || existing.email,
          phone: phone || existing.phone,
          name: name || existing.name,
          external_metadata: {
            ...existing.external_metadata,
            [channel]: {
              ...metadata,
              id: externalId,
            },
          },
        });

        return updated;
      }

      // Create new customer
      return await customerRepository.create({
        organization_id: organizationId,
        external_id: externalId,
        email,
        phone,
        name,
        external_metadata: {
          [channel]: {
            ...metadata,
            id: externalId,
          },
        },
      });
    }),

  /**
   * Privacy Capability - Erase a data subject on the provider's request (e.g.
   * a store's customers/redact webhook). Every customer of the token's
   * organization matching an identifier gets the same erasure a verified
   * deletion request runs, as a background job. Idempotent while in flight.
   */
  "privacy.eraseCustomer": pluginApiProcedure("privacy.eraseCustomer")
    .input(privacySubjectSchema)
    .mutation(async ({ input, ctx }) => {
      const { organizationId, pluginId } = ctx.pluginAuth;
      const { reference, ...identifiers } = input;
      const result = await providerPrivacyService.queueForSubject(
        "deletion",
        organizationId,
        identifiers,
        { pluginId, reference },
      );
      return { matched: result.matched, requestIds: result.requestIds };
    }),

  /**
   * Privacy Capability - Export a data subject's data on the provider's
   * request (e.g. customers/data_request). Queues the DSAR export for each
   * matching customer; the download link goes to the organization's owners
   * and admins (the controller) to forward, never to the shopper. With no
   * owner/admin email the matches are reported as `undeliverable`.
   */
  "privacy.exportCustomer": pluginApiProcedure("privacy.exportCustomer")
    .input(privacySubjectSchema)
    .mutation(async ({ input, ctx }) => {
      const { organizationId, pluginId } = ctx.pluginAuth;
      const { reference, ...identifiers } = input;
      return providerPrivacyService.queueForSubject("export", organizationId, identifiers, {
        pluginId,
        reference,
      });
    }),

  /**
   * Sources Capability - Register plugin as message source
   *
   * This registers the plugin as an available source for receiving messages.
   * Used by channel plugins like WhatsApp, Slack, etc.
   *
   * TODO: Implement actual source registration in database
   */
  "sources.register": pluginApiProcedure("sources.register")
    .input(
      z.object({
        id: z.string(),
        name: z.string(),
        category: z.enum(["messaging", "social", "email", "helpdesk"]),
        icon: z.string().optional(),
        metadata: z.record(z.string(), z.any()).optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const pluginId = ctx.pluginAuth.pluginId;

      logger.debug({ sourceId: input.id, pluginId, input }, "Registering source for plugin");

      // TODO: Implement actual source registration
      // This might involve:
      // 1. Creating/updating a Source entity in the database
      // 2. Associating the source with the plugin
      // 3. Making the source available in the dashboard

      return { success: true };
    }),

  /**
   * MCP Capability - Register local MCP server
   *
   * Registers an MCP server that runs locally with the plugin worker.
   */
  "mcp.registerLocal": pluginApiProcedure("mcp.registerLocal")
    .input(
      z.object({
        serverId: z.string().optional(), // Auto-generate if not provided
        serverPath: z.string(),
        tools: z.array(
          z.object({
            name: z.string(),
            description: z.string(),
            input_schema: z.record(z.string(), z.any()),
          }),
        ),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const { organizationId, pluginId } = ctx.pluginAuth;
      const serverId = input.serverId || `mcp-${Date.now()}`;

      logger.debug(
        {
          organizationId,
          pluginId,
          serverId,
          serverPath: input.serverPath,
          toolCount: input.tools.length,
        },
        "Registering local MCP server",
      );

      // 1. Get plugin instance
      const instance = await pluginInstanceRepository.findByOrgAndPlugin(organizationId, pluginId);
      if (!instance) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: `Plugin instance not found for ${organizationId}:${pluginId}`,
        });
      }

      // 2. Update config with MCP server definition
      const config: PluginInstanceConfigState = instance.config || {};
      if (!config.mcpServers) {
        config.mcpServers = { local: [], remote: [] };
      }

      const mcpServers = config.mcpServers;
      mcpServers.local = mcpServers.local || [];

      // Check for duplicate serverId
      if (mcpServers.local.some((s: LocalMCPServerConfig) => s.serverId === serverId)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `MCP server with ID ${serverId} already exists`,
        });
      }

      mcpServers.local.push({
        serverId,
        serverPath: input.serverPath,
        tools: input.tools,
      });

      // 3. Save to database
      await pluginInstanceRepository.updateConfig(instance.id, config);

      // 4. Register tools in registry
      await mcpRegistryService.registerTools(organizationId, pluginId, serverId, input.tools);

      logger.info({ organizationId, pluginId, serverId }, "Registered local MCP server");

      return {
        success: true,
        serverId,
        toolsRegistered: input.tools.length,
      };
    }),

  /**
   * MCP Capability - Register remote MCP server
   *
   * Registers an MCP server that runs remotely and is accessed via HTTP/SSE/WebSocket.
   */
  "mcp.registerRemote": pluginApiProcedure("mcp.registerRemote")
    .input(
      z.object({
        serverId: z.string().optional(), // Auto-generate if not provided
        url: z.string().url(),
        transport: z.enum(["http", "sse", "websocket"]),
        auth: z
          .discriminatedUnion("type", [
            // Bearer token auth
            z.object({
              type: z.literal("bearer"),
              token: z.string(),
            }),
            // API key auth
            z.object({
              type: z.literal("apiKey"),
              apiKey: z.string(),
            }),
            // OAuth2 auth
            z.object({
              type: z.literal("oauth2"),
              authorizationUrl: z.string().url(),
              tokenUrl: z.string().url(),
              scopes: z.array(z.string()),
              optionalScopes: z.array(z.string()).optional(),
              pkce: z.boolean().optional(),
              clientIdEnvVar: z.string(),
              clientSecretEnvVar: z.string(),
            }),
          ])
          .optional(),
        tools: z.array(
          z.object({
            name: z.string(),
            description: z.string(),
            input_schema: z.record(z.string(), z.any()),
          }),
        ),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const { organizationId, pluginId } = ctx.pluginAuth;
      const serverId = input.serverId || `mcp-remote-${Date.now()}`;

      // Every URL core may later fetch must point at a public host.
      const urlsToCheck = [input.url];
      if (input.auth?.type === "oauth2") {
        urlsToCheck.push(input.auth.authorizationUrl, input.auth.tokenUrl);
      }
      for (const url of urlsToCheck) {
        try {
          await validateUrlForSSRF(url);
        } catch {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: `URL is not allowed: ${url}`,
          });
        }
      }

      logger.debug(
        {
          organizationId,
          pluginId,
          serverId,
          url: input.url,
          transport: input.transport,
          toolCount: input.tools.length,
        },
        "Registering remote MCP server",
      );

      // 1. Get plugin instance
      const instance = await pluginInstanceRepository.findByOrgAndPlugin(organizationId, pluginId);
      if (!instance) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: `Plugin instance not found for ${organizationId}:${pluginId}`,
        });
      }

      // 2. Update config with MCP server definition
      const config: PluginInstanceConfigState = instance.config || {};
      if (!config.mcpServers) {
        config.mcpServers = { local: [], remote: [] };
      }

      const mcpServers = config.mcpServers;
      mcpServers.remote = mcpServers.remote || [];

      // Check for duplicate serverId
      if (mcpServers.remote.some((s: PersistedRemoteMCPServer) => s.serverId === serverId)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `MCP server with ID ${serverId} already exists`,
        });
      }

      mcpServers.remote.push({
        serverId,
        url: input.url,
        transport: input.transport,
        auth: input.auth,
        tools: input.tools,
      });

      // 3. Save to database (auth credentials will be encrypted by repository)
      await pluginInstanceRepository.updateConfig(instance.id, config);

      // 4. Register tools in registry
      await mcpRegistryService.registerTools(organizationId, pluginId, serverId, input.tools);

      logger.info({ organizationId, pluginId, serverId }, "Registered remote MCP server");

      return {
        success: true,
        serverId,
        toolsRegistered: input.tools.length,
      };
    }),

  /**
   * Plugin state (H4) - a worker's own key/value store that survives restarts.
   * Scoped to the token's organization and plugin id; no capability needed.
   */
  /**
   * Credentials - a worker pulls a secret its manifest declares. Core checks the
   * capability the manifest binds the credential to, refreshes an expiring access
   * token, audits the issue and never returns a refresh token.
   */
  "credentials.get": pluginApiProcedure("credentials.get")
    .input(z.object({ name: z.string().min(1).max(64) }))
    .mutation(async ({ input, ctx }) => {
      const { organizationId, pluginId, capabilities } = ctx.pluginAuth;
      return issueCredential({ organizationId, pluginId, capabilities, name: input.name });
    }),

  "state.get": pluginApiProcedure("state.get")
    .input(z.object({ key: z.string().min(1).max(255) }))
    .mutation(async ({ input, ctx }) => {
      const { organizationId, pluginId } = ctx.pluginAuth;
      return { value: await pluginStateService.get(organizationId, pluginId, input.key) };
    }),

  "state.set": pluginApiProcedure("state.set")
    .input(
      z.object({
        key: z.string().min(1).max(255),
        value: z.unknown(),
        ttlMs: z
          .number()
          .int()
          .positive()
          .max(90 * 24 * 60 * 60 * 1000)
          .optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const { organizationId, pluginId } = ctx.pluginAuth;
      try {
        await pluginStateService.set(organizationId, pluginId, input.key, input.value, input.ttlMs);
      } catch (error) {
        if (error instanceof PluginStateLimitError) {
          throw new TRPCError({ code: "BAD_REQUEST", message: error.message });
        }
        throw error;
      }
      return { ok: true };
    }),

  "state.delete": pluginApiProcedure("state.delete")
    .input(z.object({ key: z.string().min(1).max(255) }))
    .mutation(async ({ input, ctx }) => {
      const { organizationId, pluginId } = ctx.pluginAuth;
      await pluginStateService.delete(organizationId, pluginId, input.key);
      return { ok: true };
    }),

  /**
   * Products Capability - Bulk upsert canonical products from a plugin adapter
   *
   * Called by product-source plugins (e.g. Shopify) from their `onStart` /
   * webhook handlers via `ctx.productSource.upsert(...)`. Idempotent on
   * (source, externalId). Returns counts so the worker can log progress.
   */
  "products.upsertMany": pluginApiProcedure("products.upsertMany")
    .input(
      z.object({
        products: z
          .array(
            z.object({
              externalId: z.string().min(1),
              handle: z.string().min(1),
              title: z.string().min(1),
              descriptionHtml: z.string().optional(),
              descriptionShortHtml: z.string().optional(),
              vendor: z.string().optional(),
              productType: z.string().optional(),
              status: z.nativeEnum(ProductStatus).optional(),
              tags: z.array(z.string()).optional(),
              categories: z.array(z.record(z.string(), z.any())).optional(),
              options: z.array(z.record(z.string(), z.any())).optional(),
              images: z.array(z.record(z.string(), z.any())).optional(),
              currency: z.string().optional(),
              sourceUrl: z.string().optional(),
              attributes: z.record(z.string(), z.any()).optional(),
              variants: z
                .array(
                  z.object({
                    externalId: z.string().min(1),
                    sku: z.string().optional(),
                    barcode: z.string().optional(),
                    title: z.string(),
                    selectedOptions: z.array(z.record(z.string(), z.any())).optional(),
                    position: z.number().int().optional(),
                    price: z.number().nonnegative().optional(),
                    compareAtPrice: z.number().nonnegative().optional(),
                    currency: z.string().optional(),
                    inventoryQuantity: z.number().int().optional(),
                    inventoryTracked: z.boolean().optional(),
                    availability: z.nativeEnum(VariantAvailability).optional(),
                    weightValue: z.number().optional(),
                    weightUnit: z.string().optional(),
                    imageSrc: z.string().optional(),
                    buyUrl: z.string().max(2048).optional(),
                    cartItemId: z.string().max(64).optional(),
                    attributes: z.record(z.string(), z.any()).optional(),
                  }),
                )
                .min(1),
            }),
          )
          .min(1)
          .max(500),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const { organizationId, pluginId } = ctx.pluginAuth;
      // Core stamps the source from the authenticated plugin identity — the
      // adapter never names itself, so it can't impersonate another source.
      const result = await productSyncService.upsertProducts(
        organizationId,
        input.products as unknown as CanonicalProduct[],
        pluginId,
      );
      return result;
    }),

  /**
   * Products Capability - Delete a product by (source, externalId)
   *
   * Called from a plugin webhook handler when the upstream platform reports
   * a deletion. Cascades to variants and product_embeddings via FK.
   */
  "products.delete": pluginApiProcedure("products.delete")
    .input(
      z.object({
        externalId: z.string().min(1),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const { organizationId, pluginId } = ctx.pluginAuth;
      // Source is the authenticated plugin id — a plugin can only delete its own
      // products.
      const removed = await productSyncService.deleteProductByExternalId(
        organizationId,
        pluginId,
        input.externalId,
      );
      return { removed };
    }),

  /**
   * Products Capability - Remove products deleted upstream
   *
   * Called after a complete full sync with every externalId the store
   * returned; this plugin's products not in the list are deleted (variants
   * and embeddings go with them).
   */
  "products.prune": pluginApiProcedure("products.prune")
    .input(
      z.object({
        keepExternalIds: z.array(z.string().min(1)).min(1).max(200_000),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const { organizationId, pluginId } = ctx.pluginAuth;
      return productSyncService.pruneProducts(organizationId, pluginId, input.keepExternalIds);
    }),

  /**
   * Storefront Capability - the addresses of the store this plugin connected.
   *
   * The chat widget is allowed on these while the plugin is enabled, so a store
   * that gets the widget from its platform needs no allowed-domain entry. Each
   * call replaces the list; an empty list clears it.
   */
  "storefront.setDomains": pluginApiProcedure("storefront.setDomains")
    .input(z.object({ domains: z.array(storefrontDomainSchema).max(20) }))
    .mutation(async ({ input, ctx }) => {
      const { organizationId, pluginId } = ctx.pluginAuth;
      const instance = await pluginInstanceRepository.findByOrgAndPlugin(organizationId, pluginId);
      if (!instance) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Plugin instance not found" });
      }
      const domains = [...new Set(input.domains)];
      await pluginInstanceRepository.setStorefrontDomains(instance.id, domains);
      logger.info({ organizationId, pluginId, domains }, "Plugin set its store addresses");
      return { domainCount: domains.length };
    }),

  /**
   * Disputes Capability - Report a payment dispute (chargeback), D2-7/D2-8
   *
   * Called by payment-platform plugins from their webhook / onStart via
   * `ctx.disputes.report(...)`. Idempotent on (plugin, externalId). Core stamps
   * the source from the authenticated plugin id, matches the order and alerts
   * owners and admins once.
   */
  "disputes.report": pluginApiProcedure("disputes.report")
    .input(
      z.object({
        externalId: z.string().trim().min(1).max(255),
        status: z.enum(["needs_response", "under_review", "won", "lost", "closed"]),
        amount: z.string().max(32).optional(),
        currency: z.string().length(3).optional(),
        reason: z.string().max(64).optional(),
        evidenceDueBy: z.string().datetime({ offset: true }).optional(),
        initiatedAt: z.string().datetime({ offset: true }).optional(),
        orderRefs: z.array(z.string().max(255)).max(10).optional(),
        orderLabel: z.string().max(64).optional(),
        // Rendered as a link on the dashboard: https only.
        providerUrl: z.string().url().max(2048).startsWith("https://").optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const { organizationId, pluginId } = ctx.pluginAuth;
      // Imported lazily: the disputes service pulls in the audit log and mailer.
      const { disputesService } = await import("@server/services/disputes/disputes.service");
      const { created } = await disputesService.report(organizationId, pluginId, input);
      return { created };
    }),
});

/** Ordering for monotonic provider status updates. `failed` is handled separately. */
const PROVIDER_STATUS_RANK: Record<MessageProviderStatus, number> = {
  sent: 1,
  delivered: 2,
  read: 3,
  failed: 4,
};

const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * Decode a base64 string strictly. `Buffer.from` silently drops invalid
 * characters, so validate the alphabet and round-trip length first.
 */
function decodeBase64(data: string): Buffer | null {
  const normalized = data.replace(/\s+/g, "");
  if (normalized.length === 0 || normalized.length % 4 !== 0) return null;
  if (!BASE64_PATTERN.test(normalized)) return null;
  const buffer = Buffer.from(normalized, "base64");
  return buffer.length > 0 ? buffer : null;
}

/** TTL for inbound message dedupe keys — long enough to cover provider retries. */
const INBOUND_DEDUPE_TTL_SECONDS = 24 * 60 * 60; // 24h

/** Longest the dedupe claim may wait on Redis before the message is processed anyway. */
const DEDUPE_TIMEOUT_MS = 250;

/**
 * Helper: Atomically claim a provider message id for dedupe.
 *
 * Generic across channels — the key is namespaced by org + channel + provider
 * message id so two channels (or two orgs) never collide. Uses Redis SETNX with
 * a short TTL: returns `true` when this call set the key (first time we've seen
 * the message), `false` when the key already existed (duplicate delivery).
 *
 * If Redis is unavailable we fail open (return `true`) so message processing is
 * never blocked by a cache outage — at-least-once is preferable to dropping.
 */
async function claimProviderMessage(
  organizationId: string,
  channel: string,
  mid: string,
): Promise<boolean> {
  // ioredis queues commands while reconnecting; do not wait on that.
  const client = redisService.isConnected() ? redisService.getClient() : null;
  if (!client) {
    return true;
  }

  const key = `dedupe:msg:${organizationId}:${channel}:${mid}`;

  try {
    const result = await Promise.race([
      client.set(key, "1", "EX", INBOUND_DEDUPE_TTL_SECONDS, "NX"),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), DEDUPE_TIMEOUT_MS).unref()),
    ]);
    // A timeout counts as unavailable: process the message.
    return result === "OK" || result === null;
  } catch (error) {
    logger.error({ err: error, organizationId, channel, mid }, "Inbound dedupe check failed");
    return true;
  }
}

/** Give back a claim taken by `claimProviderMessage`. Never throws. */
async function releaseProviderMessage(
  organizationId: string,
  channel: string,
  mid: string,
): Promise<void> {
  const client = redisService.isConnected() ? redisService.getClient() : null;
  if (!client) return;
  try {
    await client.del(`dedupe:msg:${organizationId}:${channel}:${mid}`);
  } catch (error) {
    logger.error({ err: error, organizationId, channel, mid }, "Inbound dedupe release failed");
  }
}

/**
 * Run `oauthService.revokeOAuth` on the next tick, after the plugin's
 * `connection.revoke` call has been answered — the revoke stops that worker.
 */
export function scheduleConnectionRevoke(organizationId: string, pluginId: string): void {
  setImmediate(() => {
    oauthService.revokeOAuth(organizationId, pluginId).catch((error: unknown) => {
      logger.error({ err: error, organizationId, pluginId }, "Failed to revoke plugin connection");
    });
  });
}
