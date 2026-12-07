import crypto from "node:crypto";
import type { HayLogger } from "@hay/plugin-sdk/types";
import type { TelegramApi } from "./telegram-api.js";

/** Ports Telegram delivers webhooks to (setWebhook notes). */
const WEBHOOK_PORTS = new Set(["", "443", "80", "88", "8443"]);

/**
 * The public URL core proxies to this org's worker (`/v1/plugins/<id>/webhook`),
 * or null when the API is not reachable by Telegram: setWebhook needs a public
 * HTTPS URL on port 443, 80, 88 or 8443.
 */
export function webhookUrl(
  publicUrl: string | undefined,
  pluginId: string | undefined,
  orgId: string,
): string | null {
  if (!publicUrl || !pluginId) return null;
  let parsed: URL;
  try {
    parsed = new URL(publicUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" || !WEBHOOK_PORTS.has(parsed.port)) return null;
  if (/^(localhost|127\.|0\.0\.0\.0|\[::1\])/.test(parsed.hostname)) return null;
  const base = publicUrl.replace(/\/$/, "");
  return `${base}/v1/plugins/${encodeURIComponent(pluginId)}/webhook?organizationId=${encodeURIComponent(orgId)}`;
}

/**
 * The `secret_token` Telegram echoes in `X-Telegram-Bot-Api-Secret-Token`.
 *
 * Derived from the bot token and the org id instead of stored: it survives
 * worker restarts with no extra secret to keep, changes when the token is
 * rotated in BotFather, and never reveals the token. Hex fits Telegram's
 * allowed alphabet (A-Z, a-z, 0-9, _ and -; 1-256 characters).
 */
export function webhookSecret(botToken: string, orgId: string): string {
  return crypto.createHmac("sha256", botToken).update(`hay-telegram-webhook:${orgId}`).digest("hex");
}

export type EnsureWebhookResult = "registered" | "unchanged" | "skipped_no_public_url";

/**
 * Point the bot's webhook at Hay.chat. With `force` false the call is skipped
 * when Telegram already has our URL (worker starts happen often; the secret is
 * a function of the token, and a token change always forces a fresh call).
 */
export async function ensureWebhook(args: {
  api: TelegramApi;
  url: string | null;
  secret: string;
  force: boolean;
  logger: HayLogger;
}): Promise<EnsureWebhookResult> {
  const { api, url, secret, force, logger } = args;
  if (!url) {
    logger.info("Telegram webhook not registered: the Hay.chat API URL is not public HTTPS");
    return "skipped_no_public_url";
  }
  if (!force) {
    const info = await api.getWebhookInfo();
    const onlyMessages =
      Array.isArray(info.allowed_updates) &&
      info.allowed_updates.length === 1 &&
      info.allowed_updates[0] === "message";
    if (info.url === url && onlyMessages) {
      if (info.last_error_message) {
        logger.warn("Telegram reports a recent webhook delivery error", {
          lastErrorDate: info.last_error_date,
          lastErrorMessage: info.last_error_message,
          pending: info.pending_update_count,
        });
      }
      return "unchanged";
    }
  }
  await api.setWebhook(url, secret);
  logger.info("Telegram webhook registered");
  return "registered";
}
