/**
 * Minimal Telegram Bot API client (https://core.telegram.org/bots/api).
 *
 * Every call is `POST https://api.telegram.org/bot<token>/<method>` with a JSON
 * body ("Making requests"). The response is `{ ok, result }` on success and
 * `{ ok: false, error_code, description, parameters? }` on failure, where
 * `parameters.retry_after` is the flood-control wait in seconds
 * (ResponseParameters). The token is part of the URL, so URLs are never logged.
 */

export const TELEGRAM_API_BASE = "https://api.telegram.org";

/** A Bot API refusal (`ok: false`) or a transport failure (`status` 0). */
export class TelegramApiError extends Error {
  constructor(
    message: string,
    /** HTTP status, or 0 when the request never got an answer. */
    readonly status: number,
    /** Bot API `error_code` (usually equal to the HTTP status). */
    readonly errorCode?: number,
    /** Seconds to wait before retrying, from `parameters.retry_after` on 429. */
    readonly retryAfter?: number,
  ) {
    super(message);
    this.name = "TelegramApiError";
  }

  get isRateLimited(): boolean {
    return this.errorCode === 429 || this.status === 429;
  }

  get isUnauthorized(): boolean {
    return this.errorCode === 401 || this.status === 401;
  }

  /** 400 "can't parse entities": the formatted text was refused, plain text may pass. */
  get isParseError(): boolean {
    return (this.errorCode === 400 || this.status === 400) && /parse entities/i.test(this.message);
  }
}

/** BotFullInfo, the fields this plugin reads (returned by getMe). */
export interface TelegramBotInfo {
  id: number;
  is_bot: boolean;
  first_name: string;
  username?: string;
}

/** WebhookInfo, the fields this plugin reads. */
export interface TelegramWebhookInfo {
  url: string;
  pending_update_count: number;
  last_error_date?: number;
  last_error_message?: string;
  allowed_updates?: string[];
}

/** The part of a sent Message this plugin reads. */
export interface TelegramSentMessage {
  message_id: number;
  chat: { id: number };
}

export interface SendMessageOptions {
  parseMode?: "HTML";
}

/** Bot tokens look like `123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11`. */
const BOT_TOKEN_PATTERN = /^\d+:[A-Za-z0-9_-]+$/;

export function isBotTokenFormat(token: string): boolean {
  return BOT_TOKEN_PATTERN.test(token);
}

/** The bot's numeric id: the part of the token before the colon. */
export function botIdFromToken(token: string): string | null {
  return isBotTokenFormat(token) ? token.slice(0, token.indexOf(":")) : null;
}

interface BotApiEnvelope<T> {
  ok?: boolean;
  result?: T;
  error_code?: number;
  description?: string;
  parameters?: { retry_after?: number; migrate_to_chat_id?: number };
}

export class TelegramApi {
  constructor(
    private readonly token: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  getMe(): Promise<TelegramBotInfo> {
    return this.call<TelegramBotInfo>("getMe", {});
  }

  getWebhookInfo(): Promise<TelegramWebhookInfo> {
    return this.call<TelegramWebhookInfo>("getWebhookInfo", {});
  }

  /** Only `message` updates: Hay.chat answers new messages in private chats. */
  setWebhook(url: string, secretToken: string): Promise<boolean> {
    return this.call<boolean>("setWebhook", {
      url,
      secret_token: secretToken,
      allowed_updates: ["message"],
    });
  }

  sendMessage(
    chatId: string,
    text: string,
    options: SendMessageOptions = {},
  ): Promise<TelegramSentMessage> {
    return this.call<TelegramSentMessage>("sendMessage", {
      chat_id: chatId,
      text,
      ...(options.parseMode ? { parse_mode: options.parseMode } : {}),
    });
  }

  private async call<T>(method: string, body: Record<string, unknown>): Promise<T> {
    let response: Response;
    try {
      response = await this.fetchImpl(`${TELEGRAM_API_BASE}/bot${this.token}/${method}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    } catch (error) {
      // Never include the URL: it carries the bot token.
      throw new TelegramApiError(
        `Telegram ${method} request failed: ${error instanceof Error ? error.message : "network error"}`,
        0,
      );
    }

    let envelope: BotApiEnvelope<T> = {};
    try {
      envelope = ((await response.json()) ?? {}) as BotApiEnvelope<T>;
    } catch {
      envelope = {};
    }

    if (response.ok && envelope.ok === true) {
      return envelope.result as T;
    }

    const retryAfter = envelope.parameters?.retry_after;
    throw new TelegramApiError(
      envelope.description ?? `Telegram ${method} failed with HTTP ${response.status}`,
      response.status,
      envelope.error_code ?? response.status,
      typeof retryAfter === "number" && retryAfter >= 0 ? retryAfter : undefined,
    );
  }
}
