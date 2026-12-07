import type { HayLogger } from "@hay/plugin-sdk/types";
import type { RouteRequest, RouteResponse } from "./http.js";
import { TelegramApiError, type TelegramApi } from "./telegram-api.js";
import { markdownToTelegramHtml, splitMarkdown, telegramHtmlToPlain } from "./format.js";

export interface DeliverContext {
  getApi: () => TelegramApi | null;
  logger: HayLogger;
  /** Waits (flood control, spacing between parts). Injectable for tests. */
  sleep?: (ms: number) => Promise<void>;
  /** Clock for the delivery budget. Injectable for tests. */
  now?: () => number;
}

interface DeliverPayload {
  to?: string;
  content?: string;
  messageId?: string;
  conversationId?: string;
  attachments?: unknown[] | null;
}

/**
 * Time this handler may spend on one delivery. Core aborts /deliver after 30 s
 * and treats that as a final failure, so the handler answers well before.
 */
export const DELIVERY_BUDGET_MS = 22_000;

/** Longest one sendMessage call may take. */
const CALL_TIMEOUT_MS = 10_000;

/** Below this much budget a call is not started: it could not finish in time. */
const MIN_CALL_MS = 1_000;

/**
 * A 429 on the first part asking for at most this long is waited out here;
 * a longer one goes back to core, which retries the whole reply later.
 */
const MAX_FIRST_PART_RETRY_AFTER_SECONDS = 5;

/** Flood-control retries per part. */
const MAX_RATE_LIMIT_RETRIES = 3;

/**
 * Pause between the parts of a long reply. Telegram asks bots to stay around
 * one message per second in a single chat (Bots FAQ, "broadcasting to users").
 */
export const PART_SPACING_MS = 1_000;

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** "telegram:123" (set on inbound) → "123". Replies only go to private chats, whose ids are positive. */
export function chatIdFrom(to: string): string | null {
  if (!to.startsWith("telegram:")) return null;
  const id = to.slice("telegram:".length);
  return /^[1-9]\d*$/.test(id) ? id : null;
}

/** Thrown when the delivery budget runs out before a part could be sent. */
class BudgetExhausted extends Error {
  constructor(readonly retryAfter?: number) {
    super("delivery budget exhausted");
  }
}

/**
 * Outbound delivery, called by core's ChannelDeliveryService.
 *
 * The Markdown reply is split into parts of at most 4096 characters (the
 * sendMessage limit) and each part is sent as Telegram HTML; a part Telegram
 * cannot parse is resent as plain text. Parts are spaced one second apart.
 * Each call times out after 10 s and the whole delivery stays within 22 s, so
 * core (which aborts at 30 s) always gets an answer.
 *
 * Answers follow core's /deliver contract (only 429 and 503 are retried):
 *   - sent                                → 200 { success: true, providerMessageId }
 *   - flood control (429), nothing sent   → 429 { success: false, error: "rate_limited" }
 *     with Retry-After; a wait of 5 s or less is first waited out here
 *   - connection never made, nothing sent → 503 telegram_unreachable (core retries)
 *   - Telegram 5xx, timeout, dropped connection → 500 delivery_unconfirmed, final:
 *     Telegram may have sent the message, and a retry would send it twice
 *   - bad token (401)                     → 200 { success: false, error: "bot_token_invalid" }
 *   - blocked by the user (403)           → 200 { success: false, error: "bot_blocked" }
 *   - other 4xx (chat not found, …)       → 200 { success: false, error: "telegram_<code>" }
 *   - some parts sent, then a failure     → 200 { success: false, error: "partial_delivery" },
 *     never a retry that would send the first parts twice. A 429 on a later part
 *     is waited out while the budget allows.
 */
export async function deliverHandler(
  req: RouteRequest,
  res: RouteResponse,
  ctx: DeliverContext,
): Promise<void> {
  const { logger } = ctx;
  const sleep = ctx.sleep ?? defaultSleep;
  const now = ctx.now ?? Date.now;
  const deadline = now() + DELIVERY_BUDGET_MS;
  const remaining = () => deadline - now();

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

  const send = (body: string, parseMode?: "HTML") => {
    if (remaining() < MIN_CALL_MS) throw new BudgetExhausted();
    const timeoutMs = Math.min(CALL_TIMEOUT_MS, remaining());
    return api.sendMessage(chatId, body, parseMode ? { parseMode, timeoutMs } : { timeoutMs });
  };

  const sendPart = async (markdown: string) => {
    const html = markdownToTelegramHtml(markdown);
    try {
      return await send(html, "HTML");
    } catch (error) {
      if (error instanceof TelegramApiError && error.isParseError) {
        logger.warn("Telegram refused the formatting — sending as plain text", { messageId });
        return send(telegramHtmlToPlain(html));
      }
      throw error;
    }
  };

  /** Wait out flood control while the budget allows (first part: only short waits). */
  const sendWithRetry = async (markdown: string, isFirstPart: boolean) => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await sendPart(markdown);
      } catch (error) {
        if (!(error instanceof TelegramApiError) || !error.isRateLimited) throw error;
        const waitSeconds = error.retryAfter;
        if (waitSeconds === undefined || attempt >= MAX_RATE_LIMIT_RETRIES) throw error;
        if (isFirstPart && waitSeconds > MAX_FIRST_PART_RETRY_AFTER_SECONDS) throw error;
        if (waitSeconds * 1000 + MIN_CALL_MS > remaining()) {
          if (isFirstPart) throw error;
          throw new BudgetExhausted(waitSeconds);
        }
        await sleep(waitSeconds * 1000);
      }
    }
  };

  const sentIds: string[] = [];
  try {
    const parts = splitMarkdown(text);
    for (const [index, part] of parts.entries()) {
      if (index > 0) {
        if (remaining() < PART_SPACING_MS + MIN_CALL_MS) throw new BudgetExhausted();
        await sleep(PART_SPACING_MS);
      }
      const sent = await sendWithRetry(part, index === 0);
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

  if (error instanceof BudgetExhausted) {
    // Only reachable before anything was sent if the budget is gone already.
    logger.error("Telegram delivery ran out of time before sending", detail);
    res.status(503).json({ success: false, error: "telegram_unavailable" });
    return;
  }

  if (!(error instanceof TelegramApiError)) {
    logger.error("Telegram delivery failed unexpectedly", detail);
    res.status(500).json({ success: false, error: "internal_error" });
    return;
  }

  if (!error.certainlyNotSent) {
    // 5xx, timeout or dropped connection: Telegram may have sent it. Final, so
    // core does not send the same reply twice.
    logger.error("Telegram delivery unconfirmed — not retried", detail);
    res.status(500).json({ success: false, error: "delivery_unconfirmed" });
    return;
  }

  if (error.status === 0) {
    logger.warn("Telegram unreachable, nothing sent — core will retry", detail);
    res.status(503).json({ success: false, error: "telegram_unreachable" });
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
  logger.error("Telegram refused the message", detail);
  res.status(200).json({ success: false, error: `telegram_${error.errorCode ?? error.status}` });
}
