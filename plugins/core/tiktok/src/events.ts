/**
 * TikTok Business Messaging webhook events.
 *
 * Every delivery is one event:
 *   { client_key, event, create_time, user_openid, content: "<JSON string>" }
 * where `content` is a JSON document serialised into a string. Schemas:
 * https://business-api.tiktok.com/portal/docs?id=1832190670631937
 */

/** A direct message, parsed from the `content` of `im_receive_msg` / `im_send_msg`. */
export interface TikTokMessage {
  conversationId: string;
  messageId: string;
  /** Epoch milliseconds. */
  timestamp?: number;
  /** TikTok username of the sender. */
  fromUsername?: string;
  /** TikTok username of the receiver. */
  toUsername?: string;
  /** The TikTok user's id, stable across TikTok's business APIs. */
  uniqueIdentifier?: string;
  senderRole?: string;
  type: string;
  text?: string;
  /** Link to the shared post, for `share_post` messages. */
  postUrl?: string;
  /** Set on TikTok's own automatic messages (welcome message, keyword reply…). */
  autoMessageType?: string;
  /** Where the message was sent from: APP, WEB, API, OTHERS or UNKNOWN_SOURCE. */
  source?: string;
  isFollower?: boolean;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** Parse the `content` string of a message event; null when it is not a usable message. */
export function parseMessageContent(content: unknown): TikTokMessage | null {
  if (typeof content !== "string") return null;

  let parsed: Record<string, unknown> | undefined;
  try {
    parsed = record(JSON.parse(content));
  } catch {
    return null;
  }
  if (!parsed) return null;

  const conversationId = text(parsed.conversation_id);
  const messageId = text(parsed.message_id);
  const type = text(parsed.type);
  if (!conversationId || !messageId || !type) return null;

  return {
    conversationId,
    messageId,
    type,
    timestamp: typeof parsed.timestamp === "number" ? parsed.timestamp : undefined,
    fromUsername: text(parsed.from),
    toUsername: text(parsed.to),
    uniqueIdentifier: text(parsed.unique_identifier),
    senderRole: text(record(parsed.from_user)?.role),
    text: text(record(parsed.text)?.body),
    postUrl: text(record(parsed.share_post)?.embed_url),
    autoMessageType: text(parsed.auto_message_type),
    source: text(record(parsed.message_tag)?.source),
    isFollower: typeof parsed.is_follower === "boolean" ? parsed.is_follower : undefined,
  };
}

/** Message types Hay.chat cannot show yet, described so the agent knows something arrived. */
const UNSUPPORTED_TYPE_NOUNS: Record<string, string> = {
  image: "a photo",
  video: "a video",
  sticker: "a sticker",
  emoji: "an emoji",
  template: "a card",
};

/**
 * The text Hay.chat stores for a message, or null when there is nothing to
 * store (reactions and unknown types). `sender` words the placeholder line.
 */
export function messageText(message: TikTokMessage, sender: "Customer" | "Store"): string | null {
  if (message.type === "text") return message.text ?? null;
  if (message.type === "share_post") {
    return message.postUrl
      ? `[${sender} shared a TikTok post: ${message.postUrl}]`
      : `[${sender} shared a TikTok post]`;
  }
  const noun = UNSUPPORTED_TYPE_NOUNS[message.type];
  return noun ? `[${sender} sent ${noun} that Hay.chat can't show yet]` : null;
}

/** Earliest plausible event time (2016-01-01, before TikTok's Business Messaging existed). */
const EARLIEST_EVENT_MS = Date.UTC(2016, 0, 1);

/** How far ahead of this server's clock an event time may be before it is distrusted. */
const MAX_CLOCK_SKEW_MS = 60 * 60 * 1000;

/** Below this a timestamp is read as seconds: 1e11 ms is March 1973, 1e11 s is year 5138. */
const SECONDS_THRESHOLD = 1e11;

/**
 * The time of an event in epoch milliseconds. TikTok documents the message
 * `timestamp` in milliseconds and the event `create_time` in seconds; either
 * unit is accepted. A value that is missing, not a number, before 2016 or more
 * than an hour in the future gives `now`: the event was just delivered.
 */
export function eventTimeMs(value: unknown, now: number = Date.now()): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return now;
  const ms = value < SECONDS_THRESHOLD ? value * 1000 : value;
  if (ms < EARLIEST_EVENT_MS || ms > now + MAX_CLOCK_SKEW_MS) return now;
  return ms;
}
