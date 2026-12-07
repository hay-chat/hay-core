import type { Request, Response } from "express";
import type { HayLogger } from "@hay/plugin-sdk/types";
import {
  MAX_TEXT_LENGTH,
  TIKTOK_CODE,
  TikTokApiError,
  type TikTokClient,
} from "./tiktok-client.js";

/** The connected TikTok account: its current access token and `open_id`. */
export interface TikTokConnection {
  accessToken: string;
  businessId: string;
}

export interface DeliverContext {
  client: Pick<TikTokClient, "sendText">;
  /** Read on every delivery, so a token Core has just renewed is the one used. */
  getConnection: () => TikTokConnection | null;
  logger: HayLogger;
}

interface DeliverPayload {
  to?: string;
  content?: string;
  messageId?: string;
  conversationId?: string;
  attachments?: unknown[] | null;
}

/**
 * Split a reply into messages TikTok accepts (6,000 characters each), breaking
 * at a paragraph, line or word boundary when one exists in the second half of
 * the chunk, and never between the two halves of a surrogate pair (an emoji).
 */
export function splitText(text: string, limit: number = MAX_TEXT_LENGTH): string[] {
  const chunks: string[] = [];
  let rest = text.trim();
  while (rest.length > limit) {
    const window = rest.slice(0, limit);
    const boundary = ["\n\n", "\n", " "]
      .map((separator) => window.lastIndexOf(separator))
      .find((index) => index > limit / 2);
    let cut = boundary ?? limit;
    const code = rest.charCodeAt(cut - 1);
    if (boundary === undefined && code >= 0xd800 && code <= 0xdbff) cut -= 1;
    chunks.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest.length > 0) chunks.push(rest);
  return chunks;
}

/** Why TikTok refused a send, as the stable error string Hay.chat records. */
function refusalReason(error: TikTokApiError): string {
  switch (error.code) {
    case TIKTOK_CODE.MESSAGE_BLOCKED:
      return "messaging_window_closed";
    case TIKTOK_CODE.INVALID_ACCESS_TOKEN:
      return "token_invalid";
    case TIKTOK_CODE.NO_PERMISSION:
      return "no_permission";
    case TIKTOK_CODE.NOT_FOUND:
      return "conversation_not_found";
    default:
      return `tiktok_${error.code ?? error.status}`;
  }
}

/** `to` is "tiktok:{conversation_id}" (set on inbound); anything else is not a TikTok address. */
export function conversationIdFrom(to: unknown): string | null {
  if (typeof to !== "string" || !to.startsWith("tiktok:")) return null;
  const id = to.slice("tiktok:".length);
  return id.trim() ? id : null;
}

/**
 * Outbound delivery — Hay's ChannelDeliveryService posts here to send a reply
 * on a TikTok conversation.
 *
 * TikTok only lets a business reply inside a conversation the customer
 * started, and limits how many messages it may send: up to 10 in the 48 hours
 * after the customer's first message, unlimited for 48 hours after each later
 * customer message, then 3 more until the customer writes again. TikTok
 * enforces this and answers code 40064 when a send is not allowed.
 *
 * Answers follow core's /deliver contract (only 429 and 503 are retried):
 *   - sent                                → 200 { success:true, providerMessageId? }
 *   - throttled (40100 / HTTP 429)        → 429 { success:false, error:"rate_limited" }
 *   - certainly nothing sent (TikTok system
 *     error, connection never made)       → 503 { success:false, error:"tiktok_unavailable" }
 *   - no clear answer (timeout, dropped
 *     connection, HTTP 5xx without a code)→ 500 { success:false, error:"delivery_unconfirmed" },
 *     final: TikTok may have sent it, and a retry would send it twice
 *   - window closed / limit reached       → 200 { success:false, error:"messaging_window_closed" }
 *   - token rejected                      → 200 { success:false, error:"token_invalid" }
 *   - account not allowed (region, scope) → 200 { success:false, error:"no_permission" }
 *   - attachments only (text-only channel)→ 200 { success:false, error:"attachment_type_not_supported" }
 *   - other TikTok refusal                → 200 { success:false, error:"tiktok_<code>" }
 *   - part of a long reply already sent   → 200 { success:false, error:"partial_delivery" }
 */
export async function deliverHandler(
  req: Request,
  res: Response,
  ctx: DeliverContext,
): Promise<void> {
  const { logger } = ctx;
  const { to, content, messageId, conversationId, attachments } = (req.body ??
    {}) as DeliverPayload;
  const sentIds: Array<string | null> = [];
  const lastProviderId = () => sentIds.filter((id): id is string => id !== null).pop();

  try {
    const connection = ctx.getConnection();
    if (!connection) {
      logger.error("Deliver called but TikTok is not connected");
      res.status(503).json({ success: false, error: "not_configured" });
      return;
    }

    const text = typeof content === "string" ? content.trim() : "";
    const attachmentCount = Array.isArray(attachments) ? attachments.length : 0;
    const tiktokConversationId = conversationIdFrom(to);

    if (!tiktokConversationId) {
      res.status(400).json({ success: false, error: "invalid_recipient" });
      return;
    }
    if (!text && attachmentCount === 0) {
      res.status(400).json({ success: false, error: "empty_message" });
      return;
    }
    if (!text) {
      // Text only for now: TikTok takes JPG/PNG images through a separate upload.
      res.status(200).json({ success: false, error: "attachment_type_not_supported" });
      return;
    }

    const chunks = splitText(text);

    logger.info("Delivering TikTok message", {
      conversationId,
      messageId,
      contentLength: text.length,
      parts: chunks.length,
      skippedAttachments: attachmentCount,
    });

    for (const chunk of chunks) {
      sentIds.push(
        await ctx.client.sendText(
          connection.businessId,
          tiktokConversationId,
          chunk,
          connection.accessToken,
        ),
      );
    }

    const providerMessageId = lastProviderId();
    logger.info("TikTok message delivered", { messageId, providerMessageId });
    res.status(200).json({ success: true, providerMessageId });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);

    // Part of the reply reached the customer: report it, never resend it.
    if (sentIds.length > 0) {
      logger.error("TikTok message only partly delivered", { messageId, error: detail });
      res.status(200).json({
        success: false,
        error: "partial_delivery",
        providerMessageId: lastProviderId(),
      });
      return;
    }

    if (!(error instanceof TikTokApiError)) {
      logger.error("Failed to deliver TikTok message", { messageId, error: detail });
      res.status(500).json({ success: false, error: "internal_error" });
      return;
    }

    const failure = error.failure;
    const logDetail = {
      messageId,
      code: error.code,
      status: error.status,
      requestId: error.requestId,
      error: detail,
    };
    switch (failure) {
      case "throttled":
        logger.warn("TikTok throttled the send — core will retry", logDetail);
        res.status(429).json({ success: false, error: "rate_limited" });
        return;
      case "unavailable":
        logger.warn("TikTok unavailable, nothing sent — core will retry", logDetail);
        res.status(503).json({ success: false, error: "tiktok_unavailable" });
        return;
      case "unconfirmed":
        logger.error("TikTok send unconfirmed — not retried", logDetail);
        res.status(500).json({ success: false, error: "delivery_unconfirmed" });
        return;
      case "refused": {
        const reason = refusalReason(error);
        logger.warn("TikTok refused the message", { ...logDetail, reason });
        res.status(200).json({ success: false, error: reason });
        return;
      }
    }
  }
}
