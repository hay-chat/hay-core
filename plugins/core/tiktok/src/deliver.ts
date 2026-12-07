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
 * the chunk.
 */
export function splitText(text: string, limit: number = MAX_TEXT_LENGTH): string[] {
  const chunks: string[] = [];
  let rest = text.trim();
  while (rest.length > limit) {
    const window = rest.slice(0, limit);
    const boundary = ["\n\n", "\n", " "]
      .map((separator) => window.lastIndexOf(separator))
      .find((index) => index > limit / 2);
    const cut = boundary ?? limit;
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
 * Answers (permanent provider errors are never retried):
 *   - sent                                → 200 { success:true, providerMessageId }
 *   - window closed / limit reached       → 200 { success:false, error:"messaging_window_closed" }
 *   - token rejected                      → 200 { success:false, error:"token_invalid" }
 *   - account not allowed (region, scope) → 200 { success:false, error:"no_permission" }
 *   - attachments only (text-only channel)→ 200 { success:false, error:"attachment_type_not_supported" }
 *   - other TikTok refusal                → 200 { success:false, error:"tiktok_<code>" }
 *   - part of a long reply already sent   → 200 { success:false, error:"partial_delivery" }
 *   - throttled, TikTok fault, network    → 500 (Hay may retry)
 */
export async function deliverHandler(
  req: Request,
  res: Response,
  ctx: DeliverContext,
): Promise<void> {
  const { logger } = ctx;
  const { to, content, messageId, conversationId, attachments } = (req.body ??
    {}) as DeliverPayload;
  const sentIds: string[] = [];

  try {
    const connection = ctx.getConnection();
    if (!connection) {
      logger.error("Deliver called but TikTok is not connected");
      res.status(503).json({ success: false, error: "Plugin not fully configured" });
      return;
    }

    const text = typeof content === "string" ? content.trim() : "";
    const attachmentCount = Array.isArray(attachments) ? attachments.length : 0;

    if (!to || (!text && attachmentCount === 0)) {
      res.status(400).json({ success: false, error: "Missing 'to' or 'content'" });
      return;
    }
    if (!text) {
      // Text only for now: TikTok takes JPG/PNG images through a separate upload.
      res.status(200).json({ success: false, error: "attachment_type_not_supported" });
      return;
    }

    // `to` arrives as "tiktok:{conversation_id}" (set on inbound).
    const tiktokConversationId = to.startsWith("tiktok:") ? to.slice("tiktok:".length) : to;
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

    const providerMessageId = sentIds[sentIds.length - 1];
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
        providerMessageId: sentIds[sentIds.length - 1],
      });
      return;
    }

    if (error instanceof TikTokApiError && !error.retryable) {
      const reason = refusalReason(error);
      logger.warn("TikTok refused the message", {
        messageId,
        reason,
        code: error.code,
        status: error.status,
        requestId: error.requestId,
      });
      res.status(200).json({ success: false, error: reason });
      return;
    }

    logger.error("Failed to deliver TikTok message", { messageId, error: detail });
    res.status(500).json({ success: false, error: detail });
  }
}
