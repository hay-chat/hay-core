/**
 * Minimal Twilio REST client for the SMS channel.
 *
 * Docs (checked 2026-12):
 *   - Message resource: https://www.twilio.com/docs/messaging/api/message-resource
 *     `POST https://api.twilio.com/2010-04-01/Accounts/{AccountSid}/Messages.json`,
 *     form-encoded `To`, `Body`, and `From` or `MessagingServiceSid`.
 *   - IncomingPhoneNumber: https://www.twilio.com/docs/phone-numbers/api/incomingphonenumber-resource
 *     `GET …/IncomingPhoneNumbers.json?PhoneNumber=` → `{ incoming_phone_numbers: [...] }`.
 *   - Messaging Service: https://www.twilio.com/docs/messaging/api/service-resource
 *     `GET https://messaging.twilio.com/v1/Services/{Sid}`.
 *   - Error body: https://www.twilio.com/docs/usage/twilios-response
 *     `{ status, message, code?, more_info? }`.
 *
 * Auth is HTTP Basic: `AccountSid:AuthToken`, or `ApiKeySid:ApiKeySecret`
 * (the account SID stays in the path). Credentials are never logged.
 */

export const TWILIO_API_BASE = "https://api.twilio.com";
export const TWILIO_MESSAGING_BASE = "https://messaging.twilio.com";

/** Longest a single call may take before it is aborted. */
export const DEFAULT_CALL_TIMEOUT_MS = 10_000;

/** Network errors raised before the request left this machine: Twilio cannot have seen it. */
const NOT_SENT_NETWORK_CODES = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"]);

/** Twilio error codes this plugin acts on (https://www.twilio.com/docs/api/errors). */
export const TWILIO_ERROR = {
  /** Authenticate: bad credentials. */
  AUTHENTICATE: 20003,
  /** Too Many Requests (API concurrency limit). */
  TOO_MANY_REQUESTS: 20429,
  /** The recipient replied STOP: "Attempt to send to unsubscribed recipient". */
  UNSUBSCRIBED_RECIPIENT: 21610,
} as const;

/**
 * How a request that got no Twilio answer failed:
 *   - `not_sent`: the connection was never made (refused, DNS), nothing reached Twilio;
 *   - `timeout`: aborted after the call's time budget, Twilio may have acted on it;
 *   - `failed`: any other transport error, Twilio may have acted on it.
 */
export type TransportFailure = "not_sent" | "timeout" | "failed";

/** A Twilio refusal (HTTP status ≥ 400) or a transport failure (`status` 0). */
export class TwilioApiError extends Error {
  constructor(
    message: string,
    /** HTTP status, or 0 when the request never got an answer. */
    readonly status: number,
    /** Twilio error code from the body, when there is one. */
    readonly code?: number,
    /** Seconds from a `Retry-After` header. */
    readonly retryAfter?: number,
    /** Set when `status` is 0: how the transport failed. */
    readonly transport?: TransportFailure,
  ) {
    super(message);
    this.name = "TwilioApiError";
  }

  /**
   * True when Twilio certainly did not act on the request: it refused it with a
   * 4xx (429 included), or the connection was never made. A 5xx, a timeout or a
   * dropped connection may come after Twilio already queued the message.
   */
  get certainlyNotSent(): boolean {
    if (this.status === 0) return this.transport === "not_sent";
    return this.status >= 400 && this.status < 500;
  }

  get isRateLimited(): boolean {
    return this.status === 429 || this.code === TWILIO_ERROR.TOO_MANY_REQUESTS;
  }

  get isUnauthorized(): boolean {
    return this.status === 401 || this.code === TWILIO_ERROR.AUTHENTICATE;
  }

  get isNotFound(): boolean {
    return this.status === 404;
  }

  get isOptedOut(): boolean {
    return this.code === TWILIO_ERROR.UNSUBSCRIBED_RECIPIENT;
  }
}

export interface TwilioCredentials {
  accountSid: string;
  /** Basic-auth user: the account SID, or an API key SID (SK…). */
  username: string;
  /** Basic-auth password: the auth token, or the API key secret. */
  password: string;
}

/** Who a message is sent from: one Twilio number, or a Messaging Service's sender pool. */
export type TwilioSender =
  | { kind: "number"; phoneNumber: string }
  | { kind: "service"; serviceSid: string };

export interface TwilioAccount {
  sid: string;
  friendly_name?: string;
  status?: string;
}

export interface TwilioIncomingNumber {
  sid: string;
  phone_number: string;
  sms_url?: string | null;
  sms_method?: string | null;
  capabilities?: { sms?: boolean };
}

export interface TwilioMessagingService {
  sid: string;
  friendly_name?: string;
  inbound_request_url?: string | null;
  inbound_method?: string | null;
  use_inbound_webhook_on_number?: boolean;
}

export interface TwilioSentMessage {
  sid: string;
  status?: string;
}

interface TwilioErrorBody {
  status?: number;
  message?: string;
  code?: number;
}

function networkErrorCode(error: unknown): string | undefined {
  const cause = (error as { cause?: { code?: unknown } } | null)?.cause;
  if (typeof cause?.code === "string") return cause.code;
  const own = (error as { code?: unknown } | null)?.code;
  return typeof own === "string" ? own : undefined;
}

function transportFailure(error: unknown): TransportFailure {
  if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
    return "timeout";
  }
  const code = networkErrorCode(error);
  return code && NOT_SENT_NETWORK_CODES.has(code) ? "not_sent" : "failed";
}

function retryAfterSeconds(response: Response): number | undefined {
  const raw = response.headers.get("retry-after");
  if (!raw) return undefined;
  const seconds = Number(raw);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : undefined;
}

export class TwilioApi {
  private readonly authorization: string;

  constructor(
    private readonly credentials: TwilioCredentials,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly timeoutMs: number = DEFAULT_CALL_TIMEOUT_MS,
  ) {
    this.authorization = `Basic ${Buffer.from(
      `${credentials.username}:${credentials.password}`,
    ).toString("base64")}`;
  }

  private accountPath(resource: string): string {
    return `${TWILIO_API_BASE}/2010-04-01/Accounts/${encodeURIComponent(this.credentials.accountSid)}${resource}`;
  }

  /** The account itself: checks that the SID and auth token belong together. */
  getAccount(options: { timeoutMs?: number } = {}): Promise<TwilioAccount> {
    return this.call<TwilioAccount>("GET", this.accountPath(".json"), undefined, options.timeoutMs);
  }

  /** The account's number equal to `phoneNumber` (E.164), or null. */
  async findIncomingNumber(
    phoneNumber: string,
    options: { timeoutMs?: number } = {},
  ): Promise<TwilioIncomingNumber | null> {
    const query = new URLSearchParams({ PhoneNumber: phoneNumber, PageSize: "20" });
    const page = await this.call<{ incoming_phone_numbers?: TwilioIncomingNumber[] }>(
      "GET",
      this.accountPath(`/IncomingPhoneNumbers.json?${query.toString()}`),
      undefined,
      options.timeoutMs,
    );
    return page.incoming_phone_numbers?.find((number) => number.phone_number === phoneNumber) ?? null;
  }

  getMessagingService(
    serviceSid: string,
    options: { timeoutMs?: number } = {},
  ): Promise<TwilioMessagingService> {
    return this.call<TwilioMessagingService>(
      "GET",
      `${TWILIO_MESSAGING_BASE}/v1/Services/${encodeURIComponent(serviceSid)}`,
      undefined,
      options.timeoutMs,
    );
  }

  /** Create (send) one SMS. Not idempotent: never retried after an unclear outcome. */
  sendMessage(
    to: string,
    body: string,
    sender: TwilioSender,
    options: { timeoutMs?: number } = {},
  ): Promise<TwilioSentMessage> {
    const form = new URLSearchParams({ To: to, Body: body });
    if (sender.kind === "number") form.set("From", sender.phoneNumber);
    else form.set("MessagingServiceSid", sender.serviceSid);
    return this.call<TwilioSentMessage>(
      "POST",
      this.accountPath("/Messages.json"),
      form,
      options.timeoutMs,
    );
  }

  private async call<T>(
    method: "GET" | "POST",
    url: string,
    form: URLSearchParams | undefined,
    timeoutMs: number = this.timeoutMs,
  ): Promise<T> {
    const signal = AbortSignal.timeout(Math.max(1, timeoutMs));
    const what = `Twilio ${method} ${new URL(url).pathname.replace(/AC[0-9a-fA-F]{32}/, "AC…")}`;
    let response: Response;
    let body: unknown = null;
    try {
      response = await this.fetchImpl(url, {
        method,
        headers: {
          Authorization: this.authorization,
          Accept: "application/json",
          ...(form ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
        },
        body: form?.toString(),
        signal,
      });
      try {
        body = await response.json();
      } catch (error) {
        // A body cut off by the timeout is no answer; any other unreadable body is.
        if (signal.aborted) throw error;
        body = null;
      }
    } catch (error) {
      const transport = transportFailure(error);
      throw new TwilioApiError(
        transport === "timeout"
          ? `${what} timed out`
          : `${what} failed: ${error instanceof Error ? error.message : "network error"}`,
        0,
        undefined,
        undefined,
        transport,
      );
    }

    if (response.ok) return (body ?? {}) as T;

    const error = (body ?? {}) as TwilioErrorBody;
    throw new TwilioApiError(
      error.message ?? `${what} failed with HTTP ${response.status}`,
      response.status,
      typeof error.code === "number" ? error.code : undefined,
      retryAfterSeconds(response),
    );
  }
}
