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
 * The bot's webhook already points at this Hay.chat deployment for another
 * organization: the same bot token is connected twice. Registering would
 * silently take the bot away from the other workspace.
 */
export class WebhookOwnedByOtherOrgError extends Error {
  constructor() {
    super(
      "This bot is already connected to another Hay.chat workspace. Disconnect it there first, or create a new bot with @BotFather for this workspace.",
    );
    this.name = "WebhookOwnedByOtherOrgError";
  }
}

/** True when `current` is this deployment's webhook for this plugin, but for a different org. */
function isOtherOrgWebhook(current: string, ours: string): boolean {
  if (!current || current === ours) return false;
  let a: URL;
  let b: URL;
  try {
    a = new URL(current);
    b = new URL(ours);
  } catch {
    return false;
  }
  const otherOrg = a.searchParams.get("organizationId");
  return (
    a.origin === b.origin &&
    a.pathname === b.pathname &&
    !!otherOrg &&
    otherOrg !== b.searchParams.get("organizationId")
  );
}

/**
 * Point the bot's webhook at Hay.chat.
 *
 * - The current registration is read first. When it is this deployment's
 *   webhook for another organization, nothing is changed and
 *   WebhookOwnedByOtherOrgError is thrown.
 * - Without `force` the call stops there when Telegram already has our URL
 *   (worker starts happen often; the secret is a function of the token, and a
 *   token change always forces a fresh call).
 * - With `force` (token saved or changed) the webhook is always set, and the
 *   updates Telegram queued for the previous registration are dropped.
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
  const info = await api.getWebhookInfo();
  if (isOtherOrgWebhook(info.url, url)) {
    logger.error("Telegram bot is already connected to another Hay.chat organization — webhook left alone");
    throw new WebhookOwnedByOtherOrgError();
  }
  if (!force) {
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
  await api.setWebhook(url, secret, { dropPendingUpdates: force });
  logger.info("Telegram webhook registered", { droppedPending: force });
  return "registered";
}

/**
 * Remove the webhook of a bot this org no longer uses (its token was replaced),
 * but only when it still points at this org's URL. Never throws: the old token
 * may already be revoked.
 */
export async function releaseWebhook(args: {
  api: TelegramApi;
  url: string | null;
  logger: HayLogger;
}): Promise<void> {
  const { api, url, logger } = args;
  if (!url) return;
  try {
    const info = await api.getWebhookInfo();
    if (info.url !== url) return;
    await api.deleteWebhook();
    logger.info("Webhook of the previous Telegram bot removed");
  } catch (error) {
    logger.warn("Could not remove the previous Telegram bot's webhook", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
