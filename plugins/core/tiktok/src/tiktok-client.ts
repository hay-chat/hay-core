import type { HayLogger } from "@hay/plugin-sdk/types";

/**
 * TikTok API for Business client — Business Messaging API, v1.3.
 *
 * This is the ONLY module that knows TikTok's wire contract. Every endpoint,
 * header and field below was taken from TikTok's public reference (December
 * 2026); nothing here has been exercised against the live API yet, because
 * Business Messaging access is granted only after TikTok's data security and
 * privacy review. The README lists what to confirm once access exists.
 *
 * Docs (business-api.tiktok.com/portal/docs):
 *   - Send a message to a conversation    ?id=1832184403754242
 *   - Get profile data of a TikTok account ?id=1762228399168514
 *   - Return codes                         ?id=1832184306529874
 *   - Messaging limits                     ?id=1854823717597185
 *   - Authentication (Access-Token header) ?id=1832184175482945
 *
 * Contract notes:
 *   - Every call carries the account's short-term token in an `Access-Token`
 *     header (not `Authorization`) and the account's `open_id` as `business_id`.
 *   - Responses are `{ code, message, request_id, data }`. `code: 0` is success;
 *     errors arrive as a non-zero `code`, usually with HTTP 200.
 */

const API_BASE = "https://business-api.tiktok.com/open_api/v1.3";

/** Longest text TikTok accepts in one message, spaces and emojis included. */
export const MAX_TEXT_LENGTH = 6000;

/** Hours after the customer's last message during which replies are unrestricted. */
export const REPLY_WINDOW_HOURS = 48;

/** Return codes from TikTok's "Return codes for Business Messaging API" table. */
export const TIKTOK_CODE = {
  NO_PERMISSION: 40001,
  INVALID_PARAMETER: 40002,
  NOT_FOUND: 40007,
  /** "The message is blocked due to limitation of direct message rules." */
  MESSAGE_BLOCKED: 40064,
  RATE_LIMITED: 40100,
  INVALID_ACCESS_TOKEN: 40105,
  SYSTEM_ERROR: 51065,
} as const;

/**
 * A failed TikTok call. `status` is the HTTP status (0 for a network failure);
 * `code` is TikTok's own return code when the body carried one.
 */
export class TikTokApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly code?: number,
    public readonly requestId?: string,
  ) {
    super(message);
    this.name = "TikTokApiError";
  }

  /** Worth another attempt: network failure, throttling or a TikTok-side fault. */
  get retryable(): boolean {
    if (this.code === TIKTOK_CODE.RATE_LIMITED || this.code === TIKTOK_CODE.SYSTEM_ERROR) {
      return true;
    }
    if (this.code !== undefined) return false;
    return this.status === 0 || this.status === 429 || this.status >= 500;
  }
}

export interface TikTokAccount {
  username?: string;
  displayName?: string;
  profileImage?: string;
  /** Business Messaging needs Advanced Access or a Verified Business Account. */
  eligible: boolean;
}

interface Envelope<T> {
  code?: number;
  message?: string;
  request_id?: string;
  data?: T;
}

export class TikTokClient {
  constructor(private readonly logger: HayLogger) {}

  private async request<T>(
    method: "GET" | "POST",
    path: string,
    accessToken: string,
    options: { query?: Record<string, string>; body?: Record<string, unknown> } = {},
  ): Promise<T> {
    const url = new URL(`${API_BASE}${path}`);
    for (const [key, value] of Object.entries(options.query ?? {})) {
      url.searchParams.set(key, value);
    }

    let response: Response;
    try {
      response = await fetch(url, {
        method,
        headers: {
          "Access-Token": accessToken,
          ...(options.body ? { "Content-Type": "application/json" } : {}),
        },
        body: options.body ? JSON.stringify(options.body) : undefined,
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : "unknown";
      throw new TikTokApiError(`TikTok API network error: ${reason}`, 0);
    }

    let envelope: Envelope<T> = {};
    try {
      envelope = (await response.json()) as Envelope<T>;
    } catch {
      // A body that is not JSON is treated like an empty one; the status decides.
    }

    const code = typeof envelope.code === "number" ? envelope.code : undefined;
    if (!response.ok || code !== 0) {
      const message = envelope.message || `TikTok API request failed (HTTP ${response.status})`;
      this.logger.warn("TikTok API request failed", {
        method,
        path,
        status: response.status,
        code,
        requestId: envelope.request_id,
        message,
      });
      throw new TikTokApiError(message, response.status, code, envelope.request_id);
    }

    return (envelope.data ?? {}) as T;
  }

  /**
   * Send a text message to a conversation the customer started.
   * POST /business/message/send/ — returns TikTok's message id.
   */
  async sendText(
    businessId: string,
    conversationId: string,
    text: string,
    accessToken: string,
  ): Promise<string> {
    const data = await this.request<{ message?: { message_id?: string } }>(
      "POST",
      "/business/message/send/",
      accessToken,
      {
        body: {
          business_id: businessId,
          recipient_type: "CONVERSATION",
          recipient: conversationId,
          message_type: "TEXT",
          text: { body: text },
        },
      },
    );

    const messageId = data.message?.message_id;
    if (!messageId) {
      throw new TikTokApiError("TikTok send returned no message_id", 502);
    }
    return messageId;
  }

  /**
   * The connected account's handle, name, picture and messaging eligibility.
   * GET /business/get/?business_id=…&fields=[…]
   */
  async getAccount(businessId: string, accessToken: string): Promise<TikTokAccount> {
    const data = await this.request<{
      username?: string;
      display_name?: string;
      profile_image?: string;
      is_business_account?: boolean;
      has_advanced_access?: boolean;
    }>("GET", "/business/get/", accessToken, {
      query: {
        business_id: businessId,
        fields: JSON.stringify([
          "username",
          "display_name",
          "profile_image",
          "is_business_account",
          "has_advanced_access",
        ]),
      },
    });

    return {
      username: data.username,
      displayName: data.display_name,
      profileImage: data.profile_image,
      eligible: data.is_business_account === true || data.has_advanced_access === true,
    };
  }
}
