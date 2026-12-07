import { defineHayPlugin } from "@hay/plugin-sdk";
import type { HayConfigRuntimeAPI, HayLogger, HayOrg } from "@hay/plugin-sdk/types";
import { TelegramApi, TelegramApiError, botIdFromToken, isBotTokenFormat } from "./telegram-api.js";
import {
  WebhookOwnedByOtherOrgError,
  ensureWebhook,
  releaseWebhook,
  webhookSecret,
  webhookUrl,
} from "./webhook-setup.js";
import { webhookHandler } from "./webhook.js";
import { deliverHandler } from "./deliver.js";
import { messageReceiver } from "./plugin-api.js";

/**
 * Telegram channel plugin (Bot API, https://core.telegram.org/bots/api).
 *
 * The merchant creates a bot with @BotFather and pastes its token. The worker
 * points the bot's webhook at core's proxy route for this org
 * (`/v1/plugins/<id>/webhook?organizationId=…`) with a secret_token, checks
 * that secret on every update, forwards private-chat messages to
 * `messages.receive`, and sends Hay.chat's replies with sendMessage.
 *
 * The webhook is not removed in onDisable: the runner also calls it when an
 * idle worker is stopped, and removing it there would silence the bot. After
 * the plugin is disabled, core answers Telegram with 404 and Telegram gives up.
 * When the token is replaced, the previous bot's webhook is removed.
 */

interface BotState {
  api: TelegramApi;
  token: string;
  botId: string;
  secret: string;
}

function botState(token: string | undefined, org: HayOrg): BotState | null {
  const trimmed = token?.trim();
  const botId = trimmed ? botIdFromToken(trimmed) : null;
  if (!trimmed || !botId) return null;
  return { api: new TelegramApi(trimmed), token: trimmed, botId, secret: webhookSecret(trimmed, org.id) };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function orgWebhookUrl(orgId: string): string | null {
  return webhookUrl(process.env.HAY_PUBLIC_URL, process.env.HAY_PLUGIN_ID, orgId);
}

/** Local development may run without a public HTTPS URL; elsewhere Telegram could never reach us. */
function isDevelopment(): boolean {
  return process.env.NODE_ENV === "development";
}

export default defineHayPlugin((globalCtx) => {
  const { logger } = globalCtx;
  let state: BotState | null = null;

  /** Rebuild state from config and make sure the webhook points at us. Never throws. */
  const apply = async (
    ctx: { config: HayConfigRuntimeAPI; org: HayOrg; logger: HayLogger },
    force: boolean,
  ): Promise<void> => {
    const previous = state;
    state = botState(ctx.config.getOptional<string>("botToken"), ctx.org);
    const url = orgWebhookUrl(ctx.org.id);
    if (previous && previous.token !== state?.token) {
      await releaseWebhook({ api: previous.api, url, logger: ctx.logger });
    }
    if (!state) {
      ctx.logger.info("Telegram bot token not set — channel inactive", { orgId: ctx.org.id });
      return;
    }
    try {
      await ensureWebhook({ api: state.api, url, secret: state.secret, force, logger: ctx.logger });
    } catch (error) {
      if (error instanceof WebhookOwnedByOtherOrgError) return; // logged by ensureWebhook
      ctx.logger.warn("Could not register the Telegram webhook", { error: errorMessage(error) });
    }
  };

  return {
    name: "Telegram",

    onInitialize(ctx) {
      const { register } = ctx;

      register.config({
        botToken: {
          type: "string",
          label: "Bot token",
          description:
            "The token @BotFather gave you when you created the bot, e.g. 123456789:AAH…. Use a bot only Hay.chat answers for: connecting it replaces any webhook the bot already has.",
          required: true,
          encrypted: true,
        },
      });

      register.auth.apiKey({ id: "botToken", label: "Telegram bot token", configField: "botToken" });

      register.route("POST", "/webhook", { public: true }, (req, res) =>
        webhookHandler(req, res, {
          getSecret: () => state?.secret ?? null,
          getBotId: () => state?.botId ?? null,
          receiver: messageReceiver(logger),
          logger,
        }),
      );

      register.route("POST", "/deliver", (req, res) =>
        deliverHandler(req, res, { getApi: () => state?.api ?? null, logger }),
      );
    },

    async onValidateAuth(ctx) {
      const token = ctx.config.getOptional<string>("botToken")?.trim();
      if (!token) throw new Error("Paste the bot token from @BotFather.");
      if (!isBotTokenFormat(token)) {
        throw new Error(
          "That does not look like a bot token. It has the form 123456789:AAH…; copy it again from @BotFather.",
        );
      }

      const api = new TelegramApi(token);
      try {
        const bot = await api.getMe();
        ctx.logger.info("Telegram bot token valid", { username: bot.username });
      } catch (error) {
        if (error instanceof TelegramApiError && (error.isUnauthorized || error.status === 404)) {
          throw new Error(
            "Telegram did not accept this bot token. Copy it again from @BotFather (/mybots → your bot → API Token).",
          );
        }
        throw new Error(`Could not reach Telegram to check the token: ${errorMessage(error)}`);
      }

      // Register the webhook now, so messages arrive as soon as the token is saved.
      const url = orgWebhookUrl(ctx.org.id);
      if (!url && !isDevelopment()) {
        throw new Error(
          "The token is valid, but Telegram cannot reach this Hay.chat server: its public API URL (HAY_PUBLIC_URL) must be HTTPS on port 443, 80, 88 or 8443.",
        );
      }
      try {
        await ensureWebhook({
          api,
          url,
          secret: webhookSecret(token, ctx.org.id),
          force: true,
          logger: ctx.logger,
        });
      } catch (error) {
        if (error instanceof WebhookOwnedByOtherOrgError) throw error;
        throw new Error(
          `The token is valid, but Telegram refused the webhook: ${errorMessage(error)}`,
        );
      }
      return true;
    },

    async onStart(ctx) {
      await apply(ctx, false);
    },

    async onConfigUpdate(ctx) {
      await apply(ctx, true);
    },

    async onDisable(ctx) {
      ctx.logger.info("Telegram plugin stopped", { orgId: ctx.org.id });
      state = null;
    },
  };
});
