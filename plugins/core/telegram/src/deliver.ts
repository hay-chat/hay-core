import type { HayLogger } from "@hay/plugin-sdk/types";
import type { RouteRequest, RouteResponse } from "./http.js";
import { TelegramApiError, type TelegramApi } from "./telegram-api.js";
import { markdownToTelegramHtml, splitText, telegramHtmlToPlain } from "./format.js";

export interface DeliverContext {
  getApi: () => TelegramApi | null;
  logger: HayLogger;
  /** Wait used before retrying a short flood-control pause. Injectable for tests. */
  sleep?: (ms: number) => Promise<void>;
}

interface DeliverPayload {
  to?: string;
  content?: string;
  messageId?: string;
  conversationId?: string;
  attachments?: unknown[] | null;
}

/** A 429 asking for at most this long is waited out here; longer ones go back to core. */
const MAX_INLINE_RETRY_AFTER_SECONDS = 5;

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** "telegram:123" (set on inbound) → "123"; a bare id passes through. */
function chatIdFrom(to: string): string | null {
  const id = to.startsWith("telegram:") ? to.slice("telegram:".length) : to;
  return /^-?\d+$/.test(id) ? id : null;
}

/**
 * Outbound delivery, called by core's ChannelDeliveryService.
 *
 * The Markdown reply is split into parts of at most 4096 characters (the
 * sendMessage limit) and each part is sent as Telegram HTML; a part Telegram
 * cannot parse is resent as plain text.
 *
 * Answers follow core's /deliver contract (only 429 and 503 are retried):
 *   - sent                                → 200 { success: true, providerMessageId }
 *   - flood control (429), nothing sent   → 429 { success: false, error: "rate_limited" }
 *     with Retry-After; a wait of 5 s or less is first waited out here once
 *   - Telegram 5xx, nothing sent          → 503 (core retries)
 *   - bad token (401)                     → 200 { success: false, error: "bot_token_invalid" }
 *   - blocked by the user (403)           → 200 { success: false, error: "bot_blocked" }
 *   - other 4xx (chat not found, …)       → 200 { success: false, error: "telegram_<code>" }
 *   - some parts sent, then a failure     → 200 { success: false, error: "partial_delivery" },
 *     never a retry that would send the first parts twice
 *   - network error with no answer        → 500 (not retried: the message may have gone out)
 */
export async function deliverHandler(
  req: RouteRequest,
  res: RouteResponse,
  ctx: DeliverContext,
): Promise<void> {
  const { logger } = ctx;
  const sleep = ctx.sleep ?? defaultSleep;

  const api = ctx.getApi();
  if (!api) {
    logger.error("Deliver called but the Telegram bot token is not configured");
    res.status(503).json({ success: false, error: "not_configured" });
    return;
  }

  const { to, content, messageId, attachments } = (req.body ?? {}) as DeliverPayload;
  const chatId = typeof to === "string" ? chatIdFrom(to) : null;
  const text = typeof content === "string" ? content.trim() : "";
  const fileCount = Array.isArray(attachments) ? attachments.length : 0;

  if (!chatId) {
    res.status(400).json({ success: false, error: "invalid_recipient" });
    return;
  }
  if (!text) {
    // Files are not sent to Telegram yet; a file-only reply cannot go out.
    res
      .status(fileCount ? 200 : 400)
      .json({ success: false, error: fileCount ? "attachment_type_not_supported" : "empty_message" });
    return;
  }
  if (fileCount) {
    logger.warn("Telegram delivery skips attachments (text only)", { messageId, fileCount });
  }

  const sendPart = async (markdown: string) => {
    const html = markdownToTelegramHtml(markdown);
    try {
      return await api.sendMessage(chatId, html, { parseMode: "HTML" });
    } catch (error) {
      if (error instanceof TelegramApiError && error.isParseError) {
        logger.warn("Telegram refused the formatting — sending as plain text", { messageId });
        return api.sendMessage(chatId, telegramHtmlToPlain(html));
      }
      throw error;
    }
  };

  const sendWithRetry = async (markdown: string) => {
    try {
      return await sendPart(markdown);
    } catch (error) {
      if (
        error instanceof TelegramApiError &&
        error.isRateLimited &&
        (error.retryAfter ?? Infinity) <= MAX_INLINE_RETRY_AFTER_SECONDS
      ) {
        await sleep((error.retryAfter ?? 0) * 1000);
        return sendPart(markdown);
      }
      throw error;
    }
  };

  const sentIds: string[] = [];
  try {
    for (const part of splitText(text)) {
      const sent = await sendWithRetry(part);
      sentIds.push(`${sent.chat.id}:${sent.message_id}`);
    }
  } catch (error) {
    respondToFailure(res, error, sentIds, { messageId, logger });
    return;
  }

  const providerMessageId = sentIds[sentIds.length - 1];
  logger.info("Telegram message delivered", { messageId, parts: sentIds.length });
  res.status(200).json({ success: true, providerMessageId });
}

function respondToFailure(
  res: RouteResponse,
  error: unknown,
  sentIds: string[],
  { messageId, logger }: { messageId?: string; logger: HayLogger },
): void {
  const detail = {
    messageId,
    error: error instanceof Error ? error.message : String(error),
    status: error instanceof TelegramApiError ? error.status : undefined,
  };

  if (sentIds.length) {
    logger.error("Telegram message only partly delivered", { ...detail, sent: sentIds.length });
    res.status(200).json({
      success: false,
      error: "partial_delivery",
      providerMessageId: sentIds[sentIds.length - 1],
    });
    return;
  }

  if (!(error instanceof TelegramApiError) || error.status === 0) {
    logger.error("Telegram delivery failed without an answer from Telegram", detail);
    res.status(500).json({ success: false, error: "network_error" });
    return;
  }

  if (error.isRateLimited) {
    logger.warn("Telegram flood control — core will retry", { ...detail, retryAfter: error.retryAfter });
    if (error.retryAfter !== undefined) res.setHeader("Retry-After", String(error.retryAfter));
    res.status(429).json({ success: false, error: "rate_limited", retryAfter: error.retryAfter });
    return;
  }
  if (error.isUnauthorized) {
    logger.error("Telegram refused the bot token", detail);
    res.status(200).json({ success: false, error: "bot_token_invalid" });
    return;
  }
  if (error.status === 403 || error.errorCode === 403) {
    logger.warn("Telegram user blocked the bot or cannot be messaged", detail);
    res.status(200).json({ success: false, error: "bot_blocked" });
    return;
  }
  if (error.status >= 500) {
    logger.error("Telegram server error — core will retry", detail);
    res.status(503).json({ success: false, error: "telegram_unavailable" });
    return;
  }
  logger.error("Telegram refused the message", detail);
  res.status(200).json({ success: false, error: `telegram_${error.errorCode ?? error.status}` });
}
