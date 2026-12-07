import type { HayLogger } from "@hay/plugin-sdk/types";
import type { RouteRequest, RouteResponse } from "./http.js";
import type { OptOutStore } from "./opt-outs.js";
import { splitForSms } from "./segments.js";
import { CHANNEL, isE164, type TwilioSettings } from "./settings.js";
import { TwilioApiError, type TwilioApi } from "./twilio-api.js";

export interface DeliverContext {
  /** Null while the plugin is not configured. */
  getClient: () => { api: TwilioApi; settings: TwilioSettings } | null;
  /** Null when the worker runs without core's state API. */
  getOptOuts: () => OptOutStore | null;
  logger: HayLogger;
  /** Waits (rate limits, spacing between parts). Injectable for tests. */
  sleep?: (ms: number) => Promise<void>;
  /** Clock for the delivery budget. Injectable for tests. */
  now?: () => number;
}

interface DeliverPayload {
  to?: string;
  content?: string;
  messageId?: string;
  attachments?: unknown[] | null;
}

/**
 * Time this handler may spend on one delivery. Core aborts /deliver after 30 s
 * and treats that as a final failure, so the handler answers well before.
 */
export const DELIVERY_BUDGET_MS = 22_000;

/** Longest one Twilio call may take. */
const CALL_TIMEOUT_MS = 10_000;

/** Below this much budget a call is not started: it could not finish in time. */
const MIN_CALL_MS = 1_000;

/** A 429 on the first part asking for at most this long is waited out here. */
const MAX_FIRST_PART_RETRY_AFTER_SECONDS = 5;

/** Wait after a 429 that names no Retry-After. */
const DEFAULT_RETRY_AFTER_SECONDS = 1;

/** Rate-limit retries per part. */
const MAX_RATE_LIMIT_RETRIES = 3;

/**
 * Pause between the parts of a long reply, so they reach the handset in order
 * (each part is its own SMS; carriers do not guarantee order).
 */
export const PART_SPACING_MS = 1_000;

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** "sms:+5511912345678" (set on inbound) → "+5511912345678"; anything else → null. */
export function phoneFrom(to: string): string | null {
  const prefix = `${CHANNEL}:`;
  if (!to.startsWith(prefix)) return null;
  const phone = to.slice(prefix.length);
  return isE164(phone) ? phone : null;
}

/** Thrown when the delivery budget runs out before a part could be sent. */
class BudgetExhausted extends Error {
  constructor() {
    super("delivery budget exhausted");
  }
}

/** Thrown when the recipient is on the opt-out list (checked before sending). */
class RecipientOptedOut extends Error {
  constructor() {
    super("recipient opted out");
  }
}

/**
 * Outbound delivery, called by core's ChannelDeliveryService. Core has already
 * turned the AI's Markdown into plain text (`rendering.markdown: "plain"`).
 *
 * The reply is normalised and split into SMS-sized parts (see segments.ts),
 * each sent as its own Twilio message, one second apart. Each call times out
 * after 10 s and the whole delivery stays within 22 s, so core (which aborts
 * at 30 s) always gets an answer. Numbers that opted out are never messaged.
 *
 * Answers follow core's /deliver contract (only 429 and 503 are retried):
 *   - sent                                   → 200 { success: true, providerMessageId: <last SM sid> }
 *   - recipient opted out (list or 21610)    → 200 recipient_opted_out
 *   - rate limited (429), nothing sent       → 429 rate_limited (+ Retry-After);
 *     a wait of 5 s or less is first waited out here
 *   - connection never made, nothing sent    → 503 twilio_unreachable (core retries)
 *   - opt-out list unreadable, nothing sent  → 503 opt_out_check_failed (core retries)
 *   - no opt-out list at all (no state API)  → 500 opt_out_list_unavailable, final
 *   - Twilio 5xx, timeout, dropped connection → 500 delivery_unconfirmed, final:
 *     Twilio may have queued the message, a retry would send it twice
 *   - bad credentials (401 / 20003)          → 200 credentials_invalid
 *   - other 4xx                              → 200 twilio_<code> (e.g. twilio_21211, invalid To)
 *   - some parts sent, then a failure        → 200 partial_delivery, never a retry
 *     that would repeat the first parts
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

  const client = ctx.getClient();
  if (!client) {
    logger.error("Deliver called but the Twilio channel is not configured");
    res.status(503).json({ success: false, error: "not_configured" });
    return;
  }

  const { to, content, messageId, attachments } = (req.body ?? {}) as DeliverPayload;
  const phone = typeof to === "string" ? phoneFrom(to) : null;
  const text = typeof content === "string" ? content.trim() : "";
  const fileCount = Array.isArray(attachments) ? attachments.length : 0;

  if (!phone) {
    res.status(400).json({ success: false, error: "invalid_recipient" });
    return;
  }
  if (!text) {
    // MMS is not sent yet; a file-only reply cannot go out.
    res
      .status(fileCount ? 200 : 400)
      .json({ success: false, error: fileCount ? "attachment_type_not_supported" : "empty_message" });
    return;
  }
  if (fileCount) logger.warn("SMS delivery skips attachments (text only)", { messageId, fileCount });

  const optOuts = ctx.getOptOuts();
  if (!optOuts) {
    // Without the list a number that texted STOP could be messaged again. Fail
    // closed; the store is missing for the worker's whole life, so no retry.
    logger.error("SMS not sent: the opt-out list is unavailable (no plugin state)", { messageId });
    res.status(500).json({ success: false, error: "opt_out_list_unavailable" });
    return;
  }
  const sentSids: string[] = [];
  try {
    try {
      if (await optOuts.isOptedOut(phone)) throw new RecipientOptedOut();
    } catch (error) {
      if (error instanceof RecipientOptedOut) throw error;
      logger.error("Could not read the SMS opt-out list — nothing sent, core will retry", {
        messageId,
        error: error instanceof Error ? error.message : String(error),
      });
      res.status(503).json({ success: false, error: "opt_out_check_failed" });
      return;
    }

    const send = (body: string) => {
      if (remaining() < MIN_CALL_MS) throw new BudgetExhausted();
      return client.api.sendMessage(phone, body, client.settings.sender, {
        timeoutMs: Math.min(CALL_TIMEOUT_MS, remaining()),
      });
    };

    /** Wait out rate limits while the budget allows (first part: only short waits). */
    const sendWithRetry = async (body: string, isFirstPart: boolean) => {
      for (let attempt = 0; ; attempt++) {
        try {
          return await send(body);
        } catch (error) {
          if (!(error instanceof TwilioApiError) || !error.isRateLimited) throw error;
          const waitSeconds = error.retryAfter ?? DEFAULT_RETRY_AFTER_SECONDS;
          if (attempt >= MAX_RATE_LIMIT_RETRIES) throw error;
          if (isFirstPart && waitSeconds > MAX_FIRST_PART_RETRY_AFTER_SECONDS) throw error;
          if (waitSeconds * 1000 + MIN_CALL_MS > remaining()) {
            if (isFirstPart) throw error;
            throw new BudgetExhausted();
          }
          await sleep(waitSeconds * 1000);
        }
      }
    };

    const parts = splitForSms(text);
    for (const [index, part] of parts.entries()) {
      if (index > 0) {
        if (remaining() < PART_SPACING_MS + MIN_CALL_MS) throw new BudgetExhausted();
        await sleep(PART_SPACING_MS);
      }
      const sent = await sendWithRetry(part, index === 0);
      sentSids.push(sent.sid);
    }
  } catch (error) {
    await respondToFailure(res, error, sentSids, { messageId, phone, optOuts, logger });
    return;
  }

  logger.info("SMS delivered", { messageId, parts: sentSids.length });
  res.status(200).json({ success: true, providerMessageId: sentSids[sentSids.length - 1] });
}

async function respondToFailure(
  res: RouteResponse,
  error: unknown,
  sentSids: string[],
  ctx: { messageId?: string; phone: string; optOuts: OptOutStore; logger: HayLogger },
): Promise<void> {
  const { messageId, phone, optOuts, logger } = ctx;
  const detail = {
    messageId,
    error: error instanceof Error ? error.message : String(error),
    status: error instanceof TwilioApiError ? error.status : undefined,
    code: error instanceof TwilioApiError ? error.code : undefined,
  };

  // Twilio says the number opted out (it texted STOP to Twilio directly, or before
  // this plugin was installed): remember it, so the next reply is not even tried.
  if (error instanceof TwilioApiError && error.isOptedOut) {
    try {
      await optOuts.optOut(phone);
    } catch (storeError) {
      logger.warn("Could not record an opt-out reported by Twilio", {
        messageId,
        error: storeError instanceof Error ? storeError.message : String(storeError),
      });
    }
  }

  if (sentSids.length) {
    logger.error("SMS only partly delivered", { ...detail, sent: sentSids.length });
    res.status(200).json({
      success: false,
      error: "partial_delivery",
      providerMessageId: sentSids[sentSids.length - 1],
    });
    return;
  }

  if (error instanceof RecipientOptedOut || (error instanceof TwilioApiError && error.isOptedOut)) {
    logger.info("SMS not sent: the recipient opted out", { messageId });
    res.status(200).json({ success: false, error: "recipient_opted_out" });
    return;
  }

  if (error instanceof BudgetExhausted) {
    logger.error("SMS delivery ran out of time before sending", detail);
    res.status(503).json({ success: false, error: "twilio_unavailable" });
    return;
  }

  if (!(error instanceof TwilioApiError)) {
    logger.error("SMS delivery failed unexpectedly", detail);
    res.status(500).json({ success: false, error: "internal_error" });
    return;
  }

  if (!error.certainlyNotSent) {
    logger.error("SMS delivery unconfirmed — not retried", detail);
    res.status(500).json({ success: false, error: "delivery_unconfirmed" });
    return;
  }

  if (error.status === 0) {
    logger.warn("Twilio unreachable, nothing sent — core will retry", detail);
    res.status(503).json({ success: false, error: "twilio_unreachable" });
    return;
  }
  if (error.isRateLimited) {
    const retryAfter = error.retryAfter;
    logger.warn("Twilio rate limit — core will retry", { ...detail, retryAfter });
    if (retryAfter !== undefined) res.setHeader("Retry-After", String(retryAfter));
    res.status(429).json({ success: false, error: "rate_limited", retryAfter });
    return;
  }
  if (error.isUnauthorized) {
    logger.error("Twilio refused the credentials", detail);
    res.status(200).json({ success: false, error: "credentials_invalid" });
    return;
  }
  logger.error("Twilio refused the message", detail);
  res.status(200).json({ success: false, error: `twilio_${error.code ?? error.status}` });
}
