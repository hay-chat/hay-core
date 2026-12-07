import crypto from "node:crypto";
import type { HayLogger } from "@hay/plugin-sdk/types";
import type { RouteRequest, RouteResponse } from "./http.js";
import type { MessageReceiver } from "./plugin-api.js";

export const CHANNEL = "telegram";
export const SECRET_HEADER = "x-telegram-bot-api-secret-token";

export interface WebhookContext {
  /** The secret_token given to setWebhook; null while the plugin is not configured. */
  getSecret: () => string | null;
  /** The bot's id, to namespace update ids (each bot counts its own). */
  getBotId: () => string | null;
  receiver: MessageReceiver;
  logger: HayLogger;
}

/** The fields of a Telegram Update / Message this handler reads. */
interface TelegramUser {
  id?: number;
  is_bot?: boolean;
  first_name?: string;
  last_name?: string;
  username?: string;
  language_code?: string;
}

interface TelegramMessage {
  message_id?: number;
  date?: number;
  from?: TelegramUser;
  chat?: { id?: number; type?: string };
  text?: string;
  caption?: string;
  [field: string]: unknown;
}

interface TelegramUpdate {
  update_id?: number;
  message?: TelegramMessage;
}

/**
 * Message parts Hay.chat does not ingest yet, as the line the agent sees, so a
 * customer who only sends a photo or a voice note still gets an answer.
 */
const MEDIA_PLACEHOLDERS: Array<[field: string, line: string]> = [
  ["photo", "[Customer sent a photo]"],
  ["video", "[Customer sent a video]"],
  ["video_note", "[Customer sent a video message]"],
  ["voice", "[Customer sent a voice message]"],
  ["audio", "[Customer sent an audio file]"],
  ["document", "[Customer sent a file]"],
  ["animation", "[Customer sent a GIF]"],
  ["sticker", "[Customer sent a sticker]"],
  ["location", "[Customer shared a location]"],
  ["venue", "[Customer shared a location]"],
  ["contact", "[Customer shared a contact]"],
];

function mediaPlaceholder(message: TelegramMessage): string | null {
  const hit = MEDIA_PLACEHOLDERS.find(([field]) => message[field] !== undefined);
  return hit ? hit[1] : null;
}

/** Constant-time comparison of the secret header. */
export function secretMatches(expected: string, received: string | undefined): boolean {
  if (!received) return false;
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(received, "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function headerValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/**
 * Inbound Telegram webhook (one Update per request).
 *
 * 1. Verify `X-Telegram-Bot-Api-Secret-Token` against the secret_token we gave
 *    setWebhook (Telegram signs nothing else; there is no timestamp to check).
 * 2. Keep only new messages in private chats from people: groups, channels,
 *    bots and other update types are acknowledged and dropped.
 * 3. Forward to core with `metadata.mid = <botId>:<update_id>`: core claims it
 *    atomically, so Telegram's retries of an unacknowledged update are dropped.
 * 4. Answer 200 when handled; 500 when core failed, so Telegram retries
 *    ("we will repeat the request and give up after a reasonable number of attempts").
 */
export async function webhookHandler(
  req: RouteRequest,
  res: RouteResponse,
  ctx: WebhookContext,
): Promise<void> {
  const { logger } = ctx;

  const secret = ctx.getSecret();
  const botId = ctx.getBotId();
  if (!secret || !botId) {
    logger.warn("Telegram webhook received but the bot token is not configured");
    res.status(503).json({ error: "Plugin not fully configured" });
    return;
  }

  if (!secretMatches(secret, headerValue(req.headers[SECRET_HEADER]))) {
    logger.warn("Telegram webhook rejected — secret token missing or wrong");
    res.status(401).json({ error: "Invalid secret token" });
    return;
  }

  const update = (req.body ?? {}) as TelegramUpdate;
  const ignore = (reason: string) => {
    logger.info("Telegram update ignored", { reason, updateId: update.update_id });
    res.status(200).json({ received: true, ignored: reason });
  };

  if (typeof update.update_id !== "number") return ignore("missing_update_id");
  const message = update.message;
  if (!message) return ignore("not_a_new_message");
  if (message.chat?.type !== "private") return ignore("not_a_private_chat");
  if (!message.from || message.from.is_bot) return ignore("not_from_a_person");
  if (typeof message.chat.id !== "number") return ignore("missing_chat_id");

  const text = (typeof message.text === "string" ? message.text : message.caption ?? "").trim();
  const placeholder = mediaPlaceholder(message);
  const content = [placeholder, text].filter(Boolean).join("\n");
  if (!content) return ignore("no_supported_content");

  const from = message.from;
  const profileName = [from.first_name, from.last_name].filter(Boolean).join(" ") || undefined;

  try {
    const result = await ctx.receiver.receive({
      // In a private chat the chat id is the user's id; it is also where replies go.
      from: `telegram:${message.chat.id}`,
      content,
      channel: CHANNEL,
      senderType: "customer",
      metadata: {
        mid: `${botId}:${update.update_id}`,
        telegramMessageId: message.message_id,
        telegramChatId: message.chat.id,
        profileName,
        username: from.username,
        languageCode: from.language_code,
        timestamp: message.date,
        ...(placeholder ? { mediaPlaceholder: true } : {}),
      },
    });
    logger.info("Telegram message forwarded to Hay.chat", {
      updateId: update.update_id,
      deduped: result.deduped ?? false,
    });
    res.status(200).json({ received: true, deduped: result.deduped ?? false });
  } catch (error) {
    logger.error("Telegram webhook failed to forward the message", {
      updateId: update.update_id,
      error: error instanceof Error ? error.message : String(error),
    });
    res.status(500).json({ error: "Failed to process update" });
  }
}
