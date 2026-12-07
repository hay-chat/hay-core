import type { HaySetupStatusContext, SetupStatus } from "@hay/plugin-sdk/types";
import { TwilioApi, type TwilioSender } from "./twilio-api.js";
import { describeSender, readSettings } from "./settings.js";

/** Where the merchant sets "A message comes in" for a number. */
export const TWILIO_NUMBERS_CONSOLE_URL =
  "https://console.twilio.com/us1/develop/phone-numbers/manage/incoming";

/** Core gives the status handler 5 s; each Twilio call gets less. */
const STATUS_CALL_TIMEOUT_MS = 3_500;

const NO_PUBLIC_URL =
  "This Hay.chat server has no public API URL (HAY_PUBLIC_URL), so Twilio cannot reach it.";

/** True when Twilio sends this sender's incoming SMS to `url` with POST. */
export async function webhookPointsAt(
  api: TwilioApi,
  sender: TwilioSender,
  url: string,
): Promise<boolean> {
  const isPost = (method: string | null | undefined) => (method ?? "POST").toUpperCase() === "POST";
  if (sender.kind === "number") {
    const number = await api.findIncomingNumber(sender.phoneNumber, {
      timeoutMs: STATUS_CALL_TIMEOUT_MS,
    });
    return number?.sms_url === url && isPost(number.sms_method);
  }
  const service = await api.getMessagingService(sender.serviceSid, {
    timeoutMs: STATUS_CALL_TIMEOUT_MS,
  });
  return (
    service.use_inbound_webhook_on_number !== true &&
    service.inbound_request_url === url &&
    isPost(service.inbound_method)
  );
}

/**
 * Setup status: the credentials step is judged by core; the "webhook" step is
 * done when Twilio already points this sender at our URL. Its message is the
 * URL to paste, so the merchant can copy it from the checklist.
 */
export async function setupStatus(
  ctx: HaySetupStatusContext,
  url: string | null,
): Promise<SetupStatus> {
  const read = readSettings(ctx.config);
  if ("problem" in read) {
    return {
      state: read.problem.startsWith("missing_") ? "not_set_up" : "needs_action",
      steps: { webhook: { done: false, message: url ?? NO_PUBLIC_URL } },
    };
  }
  const { settings } = read;
  const account = describeSender(settings.sender);
  if (!url) {
    return { state: "needs_action", account, steps: { webhook: { done: false, message: NO_PUBLIC_URL } } };
  }

  try {
    const done = await webhookPointsAt(new TwilioApi(settings.rest), settings.sender, url);
    return {
      state: done ? "connected" : "needs_action",
      account,
      steps: { webhook: { done, message: url } },
    };
  } catch (error) {
    ctx.logger.warn("Could not read the Twilio webhook settings", {
      error: error instanceof Error ? error.message : String(error),
    });
    return { state: "error", account, steps: { webhook: { done: false, message: url } } };
  }
}
