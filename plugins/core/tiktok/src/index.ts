import { defineHayPlugin } from "@hay/plugin-sdk";
import type { HayAuthRuntimeAPI } from "@hay/plugin-sdk/types";
import { deliverHandler, type TikTokConnection } from "./deliver.js";
import { PluginApiClient } from "./plugin-api.js";
import { TIKTOK_CODE, TikTokApiError, TikTokClient } from "./tiktok-client.js";
import { webhookHandler } from "./webhook.js";

/**
 * TikTok channel plugin (shared Hay.chat TikTok API for Business app).
 *
 * Connects a TikTok account (Verified Business Account, or one with Advanced
 * Access) so an organisation can answer TikTok direct messages from Hay.chat,
 * through TikTok's Business Messaging API.
 *
 * Shared-app model, as for Instagram: one Hay.chat-owned developer app serves
 * every organisation. Its credentials come from the CORE environment:
 *   TIKTOK_CLIENT_ID, TIKTOK_CLIENT_SECRET — the app's "App ID" and "Secret".
 * An organisation only clicks "Connect TikTok" and authorises the app.
 *
 * Core owns the OAuth flow, token renewal (TikTok tokens last one day) and the
 * single app-level webhook URL (signature check and routing); this worker
 * handles verified events and sends replies.
 */

function credential(credentials: Record<string, unknown>, key: string): string | null {
  const value = credentials[key];
  return typeof value === "string" && value.length > 0 ? value : null;
}

export default defineHayPlugin((globalCtx) => {
  const { logger } = globalCtx;
  const client = new TikTokClient(logger);

  // Set in onStart / onConnected. The credential store behind it is renewed in
  // place before each request, so reading it per request yields a live token.
  let auth: HayAuthRuntimeAPI | null = null;
  let appId: string | null = null;

  function connection(): TikTokConnection | null {
    const credentials = auth?.get()?.credentials;
    if (!credentials) return null;
    const accessToken = credential(credentials, "accessToken");
    // `open_id` comes from TikTok's token response; `businessId` is the copy
    // onConnected stores so it survives token renewals.
    const businessId =
      credential(credentials, "businessId") ?? credential(credentials, "open_id");
    return accessToken && businessId ? { accessToken, businessId } : null;
  }

  return {
    name: "TikTok",

    onInitialize(ctx) {
      const { register, config } = ctx;

      // Per-org config is empty; the OAuth client credentials resolve from the
      // core environment through the `env` fallback on these fields.
      register.config({
        clientId: {
          type: "string",
          label: "TikTok app ID",
          description: "Hay.chat-managed TikTok developer app ID (configured by the platform)",
          required: false,
          encrypted: false,
          advanced: true,
          env: "TIKTOK_CLIENT_ID",
        },
        clientSecret: {
          type: "string",
          label: "TikTok app secret",
          description: "Hay.chat-managed TikTok developer app secret (configured by the platform)",
          required: false,
          encrypted: true,
          advanced: true,
          // Only core needs it (token exchange, renewal, webhook signature).
          serverOnly: true,
          env: "TIKTOK_CLIENT_SECRET",
        },
      });

      // "TikTok account holder" authorization (TikTok API for Business).
      // Authorize: https://business-api.tiktok.com/portal/docs?id=1832184159540418
      // Tokens:    https://business-api.tiktok.com/portal/docs?id=1832184175482945
      //
      // TikTok's flow differs from OAuth 2.0 in five ways, each declared below
      // (README.md, "How TikTok differs from OAuth 2.0").
      register.auth.oauth2({
        id: "tiktok-oauth",
        label: "Connect TikTok",
        authorizationUrl: "https://www.tiktok.com/v2/auth/authorize/",
        tokenUrl: "https://business-api.tiktok.com/open_api/v1.3/tt_user/oauth2/token/",
        // The four permissions TikTok's Business Messaging authorization guide
        // requires, plus the two that let Hay.chat show the connected account.
        scopes: [
          "user.info.basic",
          "user.info.username",
          "user.account.type",
          "message.list.read",
          "message.list.send",
          "message.list.manage",
        ],
        scopeSeparator: ",",
        // Without this TikTok skips the consent page for an account that already
        // authorised the app and redirects back with no code, so reconnecting fails.
        authorizationParams: { disable_auto_auth: "1" },
        // 1. The authorize URL names the app `client_key`.
        clientIdParam: "client_key",
        // 2. The registered redirect URL must end with "/".
        redirectUriTrailingSlash: true,
        // 3. The code is exchanged as JSON, under `auth_code`.
        tokenRequestFormat: "json",
        codeParam: "auth_code",
        // 4. Answers are `{ code, message, data: { access_token, open_id, … } }`,
        //    and an error is HTTP 200 with a non-zero `code`.
        tokenResponse: { dataPath: "data", errorCodePath: "code" },
        // 5. Renewal has its own endpoint (same JSON, same wrapped answer).
        refreshTokenUrl:
          "https://business-api.tiktok.com/open_api/v1.3/tt_user/oauth2/refresh_token/",
        clientId: config.field("clientId"),
        clientSecret: config.field("clientSecret"),
      });

      // One app-level webhook URL serves every organisation. TikTok signs each
      // delivery `TikTok-Signature: t=<unix seconds>,s=<hex HMAC-SHA256 of
      // "{t}.{raw body}">` with the app secret; Core verifies it and routes the
      // event by the receiving account's open_id.
      register.webhookRouting({
        signature: {
          header: "tiktok-signature",
          format: "sha256-hmac-timestamped",
          signatureKey: "s",
          secretEnv: "TIKTOK_CLIENT_SECRET",
        },
        routeKeyPath: { itemsPath: ".", keyPath: "user_openid" },
        dedupe: { source: "raw-body", windowSeconds: 24 * 60 * 60 },
        ack: "after-forward",
      });

      // Inbound: Core forwards verified, per-org events here.
      register.route("POST", "/webhook", { public: true }, async (req, res) => {
        await webhookHandler(req, res, {
          api: new PluginApiClient(logger),
          getAppId: () => appId,
          getBusinessId: () => connection()?.businessId ?? null,
          logger,
        });
      });

      // Outbound: ChannelDeliveryService posts here to send a reply.
      register.route("POST", "/deliver", async (req, res) => {
        await deliverHandler(req, res, { client, getConnection: connection, logger });
      });
    },

    async onValidateAuth(ctx) {
      const credentials = ctx.auth.get()?.credentials;
      if (!credentials) {
        throw new Error("No authentication configured");
      }

      const accessToken = credential(credentials, "accessToken");
      const businessId =
        credential(credentials, "businessId") ?? credential(credentials, "open_id");
      if (!accessToken || !businessId) {
        // Saved but not connected yet: the token only exists after "Connect TikTok".
        return true;
      }

      let account;
      try {
        account = await client.getAccount(businessId, accessToken);
      } catch (error) {
        if (!(error instanceof TikTokApiError) || error.failure !== "refused") {
          // TikTok could not be reached: nothing to judge the connection by.
          ctx.logger.warn("TikTok auth check skipped — TikTok unavailable", {
            error: error instanceof Error ? error.message : String(error),
          });
          return true;
        }
        if (error.code === TIKTOK_CODE.NO_PERMISSION) {
          throw new Error(
            "TikTok doesn't allow business messaging for this account. Accounts registered in " +
              "the European Economic Area, Switzerland or the UK are not supported by TikTok yet.",
          );
        }
        throw new Error("TikTok rejected the connection. Connect TikTok again.");
      }
      if (!account.eligible) {
        throw new Error(
          "This TikTok account can't use business messaging yet. Verify it as a business " +
            "account (or get Advanced Access) in TikTok, then connect again.",
        );
      }
      return true;
    },

    async onStart(ctx) {
      auth = ctx.auth;
      appId = ctx.config.getOptional<string>("clientId")?.trim() || null;

      if (!connection()) {
        ctx.logger.info(
          "TikTok not connected — the plugin is enabled but the channel is unavailable " +
            "until the organisation completes Connect TikTok.",
        );
        return;
      }
      ctx.logger.info("TikTok plugin started", { orgId: ctx.org.id });
    },

    async onConfigUpdate(ctx) {
      appId = ctx.config.getOptional<string>("clientId")?.trim() || null;
    },

    async onDisable(ctx) {
      ctx.logger.info("TikTok plugin disabled", { orgId: ctx.org.id });
      auth = null;
      appId = null;
    },

    /**
     * Fired by Core right after the OAuth tokens are stored. Returns the
     * account's `open_id` as the routing key (webhook events carry it as
     * `user_openid`) and keeps a copy in the stored credentials. Never throws:
     * a failed profile lookup must not fail the connection.
     */
    async onConnected(ctx) {
      auth = ctx.auth;

      const credentials = ctx.auth.get()?.credentials ?? {};
      const accessToken = credential(credentials, "accessToken");
      const businessId = credential(credentials, "open_id");
      if (!accessToken || !businessId) {
        ctx.logger.warn("TikTok onConnected — token response carried no open_id; not routable");
        return { routingKeys: [] };
      }

      let label: string | undefined;
      let avatarUrl: string | undefined;
      try {
        const account = await client.getAccount(businessId, accessToken);
        label = account.username ? `@${account.username}` : account.displayName;
        avatarUrl = account.profileImage;
        if (!account.eligible) {
          ctx.logger.warn(
            "Connected TikTok account is neither verified nor has Advanced Access — " +
              "TikTok will refuse business messaging for it",
            { orgId: ctx.org.id },
          );
        }
      } catch (error) {
        ctx.logger.warn("TikTok account lookup failed on connect", {
          error: error instanceof Error ? error.message : String(error),
        });
      }

      return {
        routingKeys: [businessId],
        account: label ? { label, avatarUrl } : undefined,
        credentials: { businessId },
      };
    },
  };
});
