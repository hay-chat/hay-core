import { defineHayPlugin } from "@hay/plugin-sdk";
import type { HayConfigRuntimeAPI, HayLogger } from "@hay/plugin-sdk/types";
import { deliverHandler } from "./deliver.js";
import { OptOutStore } from "./opt-outs.js";
import { messageReceiver } from "./plugin-api.js";
import {
  SETTINGS_PROBLEM_MESSAGES,
  readSettings,
  webhookUrl,
  type TwilioSettings,
} from "./settings.js";
import { TWILIO_NUMBERS_CONSOLE_URL, setupStatus } from "./setup.js";
import { TwilioApi, TwilioApiError } from "./twilio-api.js";
import { webhookHandler } from "./webhook.js";

/**
 * SMS channel through Twilio Programmable Messaging
 * (https://www.twilio.com/docs/messaging).
 *
 * The merchant pastes their own Account SID + Auth Token (and optionally an
 * API key for REST calls) and the Twilio number or Messaging Service customers
 * text, then sets that sender's "A message comes in" webhook to this org's
 * proxy route (`/v1/plugins/<id>/webhook?organizationId=…`). Inbound SMS are
 * verified with X-Twilio-Signature and forwarded to `messages.receive`; replies
 * go out through the Messages API. STOP/START/HELP keywords are left to Twilio
 * and numbers that opted out are never messaged.
 */

interface Client {
  api: TwilioApi;
  settings: TwilioSettings;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function orgWebhookUrl(orgId: string): string | null {
  return webhookUrl(process.env.HAY_PUBLIC_URL, process.env.HAY_PLUGIN_ID, orgId);
}

/** Local development may run without a public URL; elsewhere Twilio could never reach us. */
function isDevelopment(): boolean {
  return process.env.NODE_ENV === "development";
}

export default defineHayPlugin((globalCtx) => {
  const { logger } = globalCtx;
  let client: Client | null = null;
  let orgId: string | null = null;
  const optOuts = globalCtx.state ? new OptOutStore(globalCtx.state) : null;

  const apply = (ctx: { config: HayConfigRuntimeAPI; org: { id: string }; logger: HayLogger }) => {
    orgId = ctx.org.id;
    const read = readSettings(ctx.config);
    if ("problem" in read) {
      client = null;
      ctx.logger.info("Twilio SMS not configured — channel inactive", { reason: read.problem });
      return;
    }
    client = { api: new TwilioApi(read.settings.rest), settings: read.settings };
    if (!optOuts) ctx.logger.warn("Plugin state unavailable: the SMS opt-out list cannot be kept");
  };

  return {
    name: "Twilio SMS",

    onInitialize(ctx) {
      const { register } = ctx;

      register.config({
        accountSid: {
          type: "string",
          label: "Account SID",
          description: "Starts with AC. Twilio Console → Account Info.",
          required: true,
        },
        authToken: {
          type: "string",
          label: "Auth Token",
          description:
            "Twilio Console → Account Info. Hay.chat uses it to check that each incoming SMS really comes from Twilio.",
          required: true,
          encrypted: true,
        },
        sender: {
          type: "string",
          label: "Twilio number or Messaging Service",
          description:
            "The number customers text, in international format (e.g. +5511912345678), or a Messaging Service SID (MG…). Replies are sent from it.",
          required: true,
        },
        apiKeySid: {
          type: "string",
          label: "API key SID",
          description:
            "Optional. An API key (SK…) for sending messages instead of the Auth Token. Fill in the secret too.",
          required: false,
          advanced: true,
        },
        apiKeySecret: {
          type: "string",
          label: "API key secret",
          description: "Optional. The secret Twilio showed once when the API key was created.",
          required: false,
          encrypted: true,
          advanced: true,
        },
      });

      register.auth.apiKey({ id: "authToken", label: "Twilio Auth Token", configField: "authToken" });

      register.setup({
        steps: [
          { id: "twilio", kind: "fields", fields: ["accountSid", "authToken", "sender"] },
          { id: "webhook", kind: "external", url: TWILIO_NUMBERS_CONSOLE_URL },
        ],
        status: (statusCtx) => setupStatus(statusCtx, orgWebhookUrl(statusCtx.org.id)),
      });

      register.route("POST", "/webhook", { public: true }, (req, res) =>
        webhookHandler(req, res, {
          getSettings: () => client?.settings ?? null,
          getWebhookUrl: () => {
            const id = orgId ?? process.env.HAY_ORG_ID;
            return id ? orgWebhookUrl(id) : null;
          },
          getOptOuts: () => optOuts,
          receiver: messageReceiver(logger),
          logger,
        }),
      );

      register.route("POST", "/deliver", (req, res) =>
        deliverHandler(req, res, { getClient: () => client, getOptOuts: () => optOuts, logger }),
      );
    },

    async onValidateAuth(ctx) {
      const read = readSettings(ctx.config);
      if ("problem" in read) throw new Error(SETTINGS_PROBLEM_MESSAGES[read.problem]);
      const { settings } = read;

      // The Auth Token signs every webhook, so it is checked even when an API key sends.
      const tokenApi = new TwilioApi({
        accountSid: settings.accountSid,
        username: settings.accountSid,
        password: settings.authToken,
      });
      try {
        const account = await tokenApi.getAccount();
        if (account.status && account.status !== "active") {
          throw new Error(`This Twilio account is ${account.status}. Reactivate it in the Twilio Console first.`);
        }
      } catch (error) {
        if (error instanceof TwilioApiError && (error.isUnauthorized || error.isNotFound)) {
          throw new Error(
            "Twilio did not accept this Account SID and Auth Token. Copy both again from Twilio Console → Account Info.",
          );
        }
        if (error instanceof TwilioApiError) {
          throw new Error(`Could not reach Twilio to check the credentials: ${error.message}`);
        }
        throw error;
      }

      const api = new TwilioApi(settings.rest);
      const usesApiKey = settings.rest.username !== settings.accountSid;
      try {
        if (settings.sender.kind === "number") {
          const number = await api.findIncomingNumber(settings.sender.phoneNumber);
          if (!number) {
            throw new Error(
              `${settings.sender.phoneNumber} is not a number in this Twilio account. Use a number listed under Phone Numbers → Active numbers, or a Messaging Service SID.`,
            );
          }
          if (number.capabilities?.sms === false) {
            throw new Error(`${settings.sender.phoneNumber} cannot send or receive SMS. Pick an SMS-capable number.`);
          }
        } else {
          await api.getMessagingService(settings.sender.serviceSid);
        }
      } catch (error) {
        if (!(error instanceof TwilioApiError)) throw error;
        if (error.isUnauthorized && usesApiKey) {
          throw new Error(
            "Twilio did not accept the API key. Check the API key SID and secret, or leave both empty to send with the Auth Token.",
          );
        }
        if (error.isNotFound && settings.sender.kind === "service") {
          throw new Error(
            `Messaging Service ${settings.sender.serviceSid} was not found in this Twilio account. Copy its SID again from Messaging → Services.`,
          );
        }
        throw new Error(`Could not check the sender with Twilio: ${error.message}`);
      }

      if (!orgWebhookUrl(ctx.org.id) && !isDevelopment()) {
        throw new Error(
          "The credentials are valid, but Twilio cannot reach this Hay.chat server: its public API URL (HAY_PUBLIC_URL) is not set.",
        );
      }
      ctx.logger.info("Twilio credentials and sender valid", { senderKind: settings.sender.kind });
      return true;
    },

    async onStart(ctx) {
      apply(ctx);
    },

    async onConfigUpdate(ctx) {
      apply(ctx);
    },

    async onDisable(ctx) {
      ctx.logger.info("Twilio SMS plugin stopped", { orgId: ctx.org.id });
      client = null;
    },
  };
});
