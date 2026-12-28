import type { HayLogger } from "@hay/plugin-sdk/types";
import { headerValue, type RouteRequest, type RouteResponse } from "./http.js";
import type { MessageReceiver } from "./plugin-api.js";
import { keywordKind } from "./keywords.js";
import type { OptOutStore } from "./opt-outs.js";
import { CHANNEL, isE164, type TwilioSettings } from "./settings.js";
import {
  SIGNATURE_HEADER,
  SIGNATURE_SETTINGS_HEADER,
  formValue,
  isValidSignature,
  parseForm,
  type FormParams,
} from "./signature.js";

/** An empty TwiML document: Twilio sends nothing back (Hay.chat replies through the API). */
export const EMPTY_TWIML = '<?xml version="1.0" encoding="UTF-8"?><Response></Response>';

export interface WebhookContext {
  /** Null while the plugin is not configured. */
  getSettings: () => TwilioSettings | null;
  /** The URL the merchant set in Twilio (signatures cover it); null without a public API URL. */
  getWebhookUrl: () => string | null;
  /** Null when the worker runs without core's state API. */
  getOptOuts: () => OptOutStore | null;
  receiver: MessageReceiver;
  logger: HayLogger;
}

/** Most media items described in one message. */
const MAX_MEDIA = 10;

function mediaLine(contentType: string | undefined): string {
  const type = contentType?.toLowerCase() ?? "";
  if (type.startsWith("image/")) return "[Customer sent a photo]";
  if (type.startsWith("video/")) return "[Customer sent a video]";
  if (type.startsWith("audio/")) return "[Customer sent an audio file]";
  if (type === "text/vcard" || type === "text/x-vcard") return "[Customer shared a contact]";
  return "[Customer sent a file]";
}

/**
 * Lines for the MMS media Hay.chat does not ingest yet, so a customer who only
 * sends a picture still gets an answer.
 */
function mediaPlaceholders(params: FormParams): string[] {
  const count = Math.min(Number.parseInt(formValue(params, "NumMedia") ?? "0", 10) || 0, MAX_MEDIA);
  const lines: string[] = [];
  for (let i = 0; i < count; i++) {
    const line = mediaLine(formValue(params, `MediaContentType${i}`));
    if (!lines.includes(line)) lines.push(line);
  }
  return lines;
}

function isFormEncoded(req: RouteRequest): boolean {
  const type = headerValue(req.headers["content-type"]) ?? "";
  return type.toLowerCase().startsWith("application/x-www-form-urlencoded");
}

/**
 * Inbound SMS from Twilio ("A message comes in" webhook, HTTP POST).
 *
 * 1. Authenticate before anything else: `X-Twilio-Signature` must be the
 *    HMAC-SHA1, keyed with the account's Auth Token, of the configured webhook
 *    URL plus the sorted POST parameters. Anything else gets 403 and is logged
 *    at debug only (anyone can POST to a public URL).
 * 2. Keep only SMS for this account and this sender: the configured number
 *    (`To`) or Messaging Service (`MessagingServiceSid`), from a phone number.
 * 3. Opt-out keywords (STOP…) record the number and are not forwarded; opt-in
 *    (START…) removes it; HELP is left to Twilio's own reply. Messages from a
 *    number that opted out are dropped: nobody could answer them.
 * 4. Forward to core with `metadata.mid = MessageSid` (core dedupes it). An SMS
 *    sender number is not proof of identity, so `metadata.phone` is null and
 *    the number travels as `smsFrom`.
 * Handled requests answer an empty TwiML `<Response/>`; a core failure answers
 * 500 (Twilio logs error 11200 for the merchant).
 */
export async function webhookHandler(
  req: RouteRequest,
  res: RouteResponse,
  ctx: WebhookContext,
): Promise<void> {
  const { logger } = ctx;
  const reject = (status: number, reason: string) => {
    logger.debug("Twilio webhook rejected", { reason });
    res.status(status).json({ error: status === 403 ? "Invalid signature" : "Unavailable" });
  };

  const signature = headerValue(req.headers[SIGNATURE_HEADER]);
  if (!signature) return reject(403, "no_signature");

  const settings = ctx.getSettings();
  const url = ctx.getWebhookUrl();
  if (!settings || !url) {
    logger.warn("Twilio webhook received but the channel is not configured");
    res.status(503).json({ error: "Plugin not fully configured" });
    return;
  }

  // Shared-key signatures (Webhooks configuration API) are not supported.
  if (headerValue(req.headers[SIGNATURE_SETTINGS_HEADER])) return reject(403, "shared_key_signature");
  if (!isFormEncoded(req) || typeof req.rawBody !== "string") return reject(403, "not_form_encoded");

  const params = parseForm(req.rawBody);
  if (!isValidSignature(settings.authToken, signature, url, params)) {
    return reject(403, "bad_signature");
  }

  const messageSid = formValue(params, "MessageSid") ?? "";
  const ignore = (reason: string) => {
    logger.info("Twilio message ignored", { reason, messageSid });
    res.setHeader("Content-Type", "text/xml");
    res.status(200).send(EMPTY_TWIML);
  };

  if (formValue(params, "AccountSid") !== settings.accountSid) return ignore("other_account");
  if (!messageSid) return ignore("missing_message_sid");

  const from = formValue(params, "From")?.trim() ?? "";
  if (!isE164(from)) return ignore("not_a_phone_number");

  const sender = settings.sender;
  const toUs =
    sender.kind === "number"
      ? formValue(params, "To")?.trim() === sender.phoneNumber
      : formValue(params, "MessagingServiceSid") === sender.serviceSid;
  if (!toUs) return ignore("not_the_configured_sender");

  const body = formValue(params, "Body") ?? "";
  const optOuts = ctx.getOptOuts();
  const keyword = keywordKind(body, formValue(params, "OptOutType"));

  if (keyword === "opt_out" || keyword === "opt_in") {
    try {
      if (keyword === "opt_out") await optOuts?.optOut(from);
      else await optOuts?.optIn(from);
    } catch (error) {
      logger.error("Could not record an SMS opt-out change", {
        keyword,
        messageSid,
        error: error instanceof Error ? error.message : String(error),
      });
      res.status(500).json({ error: "Failed to record the keyword" });
      return;
    }
    return ignore(keyword);
  }
  if (keyword === "help") return ignore("help");

  try {
    if (await optOuts?.isOptedOut(from)) return ignore("sender_opted_out");
  } catch (error) {
    // /deliver checks again before any reply; the message itself is still worth keeping.
    logger.warn("Could not read the SMS opt-out list", {
      error: error instanceof Error ? error.message : String(error),
    });
  }

  const placeholders = mediaPlaceholders(params);
  const content = [...placeholders, body.trim()].filter(Boolean).join("\n");
  if (!content) return ignore("no_supported_content");

  try {
    const result = await ctx.receiver.receive({
      from: `${CHANNEL}:${from}`,
      content,
      channel: CHANNEL,
      senderType: "customer",
      metadata: {
        mid: messageSid,
        // Explicit null, so it replaces a phone stored on the customer earlier.
        phone: null,
        smsFrom: from,
        twilioMessageSid: messageSid,
        to: formValue(params, "To"),
        fromCountry: formValue(params, "FromCountry"),
        ...(placeholders.length ? { mediaPlaceholder: true } : {}),
      },
    });
    logger.info("SMS forwarded to Hay.chat", { messageSid, deduped: result.deduped ?? false });
    res.setHeader("Content-Type", "text/xml");
    res.status(200).send(EMPTY_TWIML);
  } catch (error) {
    logger.error("Twilio webhook failed to forward the message", {
      messageSid,
      error: error instanceof Error ? error.message : String(error),
    });
    res.status(500).json({ error: "Failed to process message" });
  }
}
