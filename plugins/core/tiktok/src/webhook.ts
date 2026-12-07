import type { Request, Response } from "express";
import type { HayLogger } from "@hay/plugin-sdk/types";
import { eventTimeMs, messageText, parseMessageContent, type TikTokMessage } from "./events.js";
import { REPLY_WINDOW_HOURS } from "./tiktok-client.js";

/** The slice of the plugin API this handler needs (a `PluginApiClient` in production). */
export interface MessageReceiver {
  mutation<T>(procedure: string, input: Record<string, unknown>): Promise<T>;
}

export interface WebhookContext {
  api: MessageReceiver;
  /** This developer app's id; events carrying another `client_key` are dropped. */
  getAppId: () => string | null;
  /** The connected account's `open_id`; events for another account are dropped. */
  getBusinessId: () => string | null;
  logger: HayLogger;
  /** Clock in milliseconds. Injectable for tests. */
  now?: () => number;
}

interface ReceiveResult {
  messageId: string | null;
  conversationId: string;
  deduped?: boolean;
}

type Outcome = "processed" | "duplicate" | "ignored";

/**
 * Inbound TikTok webhook handler.
 *
 * Trust model: TikTok signs every delivery (`TikTok-Signature: t=…,s=…`, an
 * HMAC-SHA256 of `{t}.{raw body}` keyed with the app secret) and sends all
 * organisations' events to ONE app-level callback URL. Hay Core owns that URL:
 * it verifies the signature over the raw bytes, enforces the replay window,
 * resolves the organisation from `user_openid`, drops re-deliveries, and only
 * then forwards the event here with `x-hay-webhook-verified: true`. Core strips
 * that header from outside requests, so its absence means an unverified hit.
 * The app secret never reaches this worker.
 *
 * Events:
 *   - `im_receive_msg`: a customer wrote → stored as a customer message.
 *   - `im_send_msg`: the account sent something. Sends made through the API
 *     (Hay.chat's own replies) and TikTok's automatic messages are dropped; a
 *     message typed in the TikTok app or on the web is stored as a human reply,
 *     so the AI stops answering over the owner.
 *   - anything else (`im_receive_msg_eu`, which carries no message; referrals;
 *     read receipts; automatic-message settings) is acknowledged and ignored.
 *
 * Events whose `user_openid` is not the connected account are dropped (Core
 * routes by it; this is a second check).
 *
 * Duplicate messages are dropped by Core on `metadata.mid` (TikTok's
 * `message_id`), so a redelivered event never creates a second message.
 * Handled requests answer 200; an internal failure answers 500. Core's shared
 * webhook router answers TikTok 200 before forwarding here and ignores this
 * status, so a 500 does NOT make TikTok redeliver today: a message Hay.chat
 * failed to store is lost (README, "Core support still needed").
 */
export async function webhookHandler(
  req: Request,
  res: Response,
  ctx: WebhookContext,
): Promise<void> {
  const { logger } = ctx;

  try {
    if (req.headers["x-hay-webhook-verified"] !== "true") {
      logger.warn("TikTok webhook rejected — missing internal verification header");
      res.status(403).json({ error: "unverified" });
      return;
    }

    const body = (req.body ?? {}) as Record<string, unknown>;
    const event = typeof body.event === "string" ? body.event : "";
    const businessId = typeof body.user_openid === "string" ? body.user_openid : "";

    const appId = ctx.getAppId();
    if (appId && typeof body.client_key === "string" && body.client_key !== appId) {
      logger.warn("TikTok event ignored — sent for another developer app", { event });
      res.status(200).json({ received: true, outcome: "ignored", reason: "other_app" });
      return;
    }

    const connectedId = ctx.getBusinessId();
    if (connectedId && businessId !== connectedId) {
      logger.warn("TikTok event ignored — sent for another TikTok account", { event });
      res.status(200).json({ received: true, outcome: "ignored", reason: "other_account" });
      return;
    }

    if (event !== "im_receive_msg" && event !== "im_send_msg") {
      // `im_receive_msg_eu` only says that someone in the EEA, Switzerland or
      // the UK wrote; TikTok withholds the message itself.
      logger.info("TikTok event ignored — not a message", { event, businessId });
      res.status(200).json({ received: true, outcome: "ignored", reason: "event_not_handled" });
      return;
    }

    const message = parseMessageContent(body.content);
    if (!message) {
      logger.warn("TikTok event ignored — content is not a usable message", { event, businessId });
      res.status(200).json({ received: true, outcome: "ignored", reason: "invalid_content" });
      return;
    }

    const sentAt = eventTimeMs(message.timestamp ?? body.create_time, (ctx.now ?? Date.now)());
    const outcome =
      event === "im_receive_msg"
        ? await receiveCustomerMessage(message, businessId, sentAt, ctx)
        : await receiveAccountMessage(message, businessId, ctx);

    res.status(200).json({ received: true, outcome });
  } catch (error) {
    logger.error("TikTok webhook handler error", {
      error: error instanceof Error ? error.message : String(error),
    });
    res.status(500).json({ error: "Internal server error" });
  }
}

/**
 * Hay.chat addresses a TikTok customer by conversation id: it is the only
 * recipient TikTok's send endpoint accepts.
 */
function customerAddress(message: TikTokMessage): string {
  return `tiktok:${message.conversationId}`;
}

function sharedMetadata(message: TikTokMessage, businessId: string): Record<string, unknown> {
  return {
    mid: message.messageId,
    conversationId: message.conversationId,
    businessId,
    timestamp: message.timestamp,
    messageType: message.type,
    ...(message.uniqueIdentifier ? { uniqueIdentifier: message.uniqueIdentifier } : {}),
  };
}

async function receiveCustomerMessage(
  message: TikTokMessage,
  businessId: string,
  /** When the customer wrote, epoch ms, range-checked. */
  sentAt: number,
  ctx: WebhookContext,
): Promise<Outcome> {
  const { logger } = ctx;

  if (message.senderRole === "business_account") {
    logger.warn("TikTok message ignored — received event sent by the business account", {
      businessId,
    });
    return "ignored";
  }

  const content = messageText(message, "Customer");
  if (content === null || content.trim().length === 0) {
    logger.info("TikTok message ignored — nothing to store", { businessId, type: message.type });
    return "ignored";
  }

  const result = await ctx.api.mutation<ReceiveResult>("messages.receive", {
    from: customerAddress(message),
    content,
    channel: "tiktok",
    senderType: "customer",
    // Replies are unrestricted for 48 hours after the customer's last message.
    replyWindowExpiresAt: new Date(sentAt + REPLY_WINDOW_HOURS * 60 * 60 * 1000).toISOString(),
    metadata: {
      ...sharedMetadata(message, businessId),
      ...(message.fromUsername
        ? { username: message.fromUsername, profileName: `@${message.fromUsername}` }
        : {}),
      ...(message.isFollower !== undefined ? { isFollower: message.isFollower } : {}),
    },
  });

  if (result.deduped) {
    logger.info("TikTok message already received — duplicate dropped", {
      businessId,
      mid: message.messageId,
    });
    return "duplicate";
  }

  logger.info("TikTok message forwarded to Hay orchestrator", {
    businessId,
    mid: message.messageId,
    messageId: result.messageId,
    conversationId: result.conversationId,
  });
  return "processed";
}

/** Sources that mean a person typed the message in TikTok itself. */
const HUMAN_SOURCES = new Set(["APP", "WEB"]);

async function receiveAccountMessage(
  message: TikTokMessage,
  businessId: string,
  ctx: WebhookContext,
): Promise<Outcome> {
  const { logger } = ctx;

  if (message.autoMessageType || !message.source || !HUMAN_SOURCES.has(message.source)) {
    logger.info("TikTok sent-message event ignored — not typed by a person", {
      businessId,
      source: message.source,
      autoMessageType: message.autoMessageType,
    });
    return "ignored";
  }

  const content = messageText(message, "Store");
  if (content === null || content.trim().length === 0) {
    return "ignored";
  }

  const result = await ctx.api.mutation<ReceiveResult>("messages.receive", {
    from: customerAddress(message),
    content,
    channel: "tiktok",
    senderType: "human_agent",
    metadata: {
      ...sharedMetadata(message, businessId),
      echo: true,
      source: message.source === "APP" ? "tiktok_app" : "tiktok_web",
    },
  });

  if (result.deduped) return "duplicate";

  logger.info("TikTok reply typed in TikTok stored as a human message", {
    businessId,
    mid: message.messageId,
    messageId: result.messageId,
  });
  return "processed";
}
