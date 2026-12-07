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

/** Longest one TikTok API call may take before it is aborted. */
export const REQUEST_TIMEOUT_MS = 10_000;

/** Network errors raised before the request left this machine: TikTok cannot have seen it. */
const NOT_SENT_NETWORK_CODES = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"]);

/**
 * What a failed call means for a retry:
 *   - `throttled`: TikTok's rate limit (code 40100, or HTTP 429 with no code); nothing was done;
 *   - `unavailable`: certainly nothing was done (TikTok answered "system error",
 *     or the connection was never made); safe to try again;
 *   - `refused`: TikTok refused the request for a reason a retry will not fix;
 *   - `unconfirmed`: no clear answer (timeout, dropped connection, HTTP 5xx with
 *     no TikTok code); TikTok may have acted on it, so it must not be repeated.
 */
export type TikTokFailure = "throttled" | "unavailable" | "refused" | "unconfirmed";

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
    /** For `status` 0: true when the connection was never made. */
    public readonly notSent = false,
  ) {
    super(message);
    this.name = "TikTokApiError";
  }

  get failure(): TikTokFailure {
    if (this.code === TIKTOK_CODE.RATE_LIMITED) return "throttled";
    if (this.code === TIKTOK_CODE.SYSTEM_ERROR) return "unavailable";
    if (this.code !== undefined) return "refused";
    if (this.status === 0) return this.notSent ? "unavailable" : "unconfirmed";
    if (this.status === 429) return "throttled";
    if (this.status >= 400 && this.status < 500) return "refused";
    return "unconfirmed";
  }
}

function networkErrorCode(error: unknown): string | undefined {
  const cause = (error as { cause?: { code?: unknown } } | null)?.cause;
  if (typeof cause?.code === "string") return cause.code;
  const own = (error as { code?: unknown } | null)?.code;
  return typeof own === "string" ? own : undefined;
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

    const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    let response: Response;
    let envelope: Envelope<T> = {};
    try {
      response = await fetch(url, {
        method,
        headers: {
          "Access-Token": accessToken,
          ...(options.body ? { "Content-Type": "application/json" } : {}),
        },
        body: options.body ? JSON.stringify(options.body) : undefined,
        signal,
      });
      try {
        envelope = ((await response.json()) ?? {}) as Envelope<T>;
      } catch (error) {
        // A body cut off by the timeout is no answer; any other non-JSON body is
        // treated like an empty one and the status decides.
        if (signal.aborted) throw error;
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : "unknown";
      const code = networkErrorCode(error);
      throw new TikTokApiError(
        `TikTok API network error: ${reason}`,
        0,
        undefined,
        undefined,
        code !== undefined && NOT_SENT_NETWORK_CODES.has(code),
      );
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
   * POST /business/message/send/ — returns TikTok's message id, or null when
   * TikTok confirmed the send (code 0) without one: the message went out, so
   * it is a success, never a retry that would send it twice.
   */
  async sendText(
    businessId: string,
    conversationId: string,
    text: string,
    accessToken: string,
  ): Promise<string | null> {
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
      this.logger.warn("TikTok confirmed a send without a message_id");
      return null;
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
