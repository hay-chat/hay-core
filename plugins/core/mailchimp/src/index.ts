/**
 * Mailchimp Plugin
 *
 * Connects a Mailchimp account (Marketing API v3) so the agent can run the
 * newsletter and email-preference playbooks: tell a customer whether they are
 * subscribed, sign them up (double opt-in when the audience uses it), update
 * their fields, unsubscribe them, manage their tags and check which emails
 * they were sent. Spawns a local Node MCP server (./mcp/index.js).
 *
 * Two connection modes (`authMode`, see ./connection.ts): Hay.chat's Mailchimp
 * OAuth app (MAILCHIMP_CLIENT_ID / MAILCHIMP_CLIENT_SECRET on the server), or
 * an API key the merchant pastes.
 *
 * @see https://mailchimp.com/developer/marketing/
 */

import { defineHayPlugin } from "@hay/plugin-sdk";
import {
  OAUTH_AUTHORIZE_URL,
  OAUTH_TOKEN_URL,
  apiBaseUrl,
  defaultAuthMode,
  fetchMetadata,
  getAuthMode,
  readConnection,
  resolveDc,
  validationError,
} from "./connection.js";

const VALIDATE_TIMEOUT_MS = 15000;

export default defineHayPlugin((globalCtx) => ({
  name: "Mailchimp",

  onInitialize(ctx) {
    ctx.register.config({
      authMode: {
        type: "string",
        label: "Connection mode",
        description:
          "Connect with Mailchimp: approve Hay.chat in your Mailchimp account in one click. " +
          "API key: paste a key you created in Mailchimp.",
        options: [
          { label: "Connect with Mailchimp (recommended)", value: "oauth" },
          { label: "API key", value: "apiKey" },
        ],
        default: defaultAuthMode(),
      },
      clientId: {
        type: "string",
        label: "OAuth client ID",
        description: "Set by the Hay.chat server (MAILCHIMP_CLIENT_ID). Leave empty.",
        required: false,
        serverOnly: true,
        env: "MAILCHIMP_CLIENT_ID",
        showWhen: { field: "authMode", equals: "oauth" },
      },
      clientSecret: {
        type: "string",
        label: "OAuth client secret",
        description: "Set by the Hay.chat server (MAILCHIMP_CLIENT_SECRET). Leave empty.",
        required: false,
        encrypted: true,
        serverOnly: true,
        env: "MAILCHIMP_CLIENT_SECRET",
        showWhen: { field: "authMode", equals: "oauth" },
      },
      apiKey: {
        type: "string",
        label: "API key",
        description:
          "In Mailchimp open Account → Extras → API keys (admin.mailchimp.com/account/api), click " +
          "Create New Key and copy the whole key (it ends with your data center, like -us6).",
        // Required in API key mode only; onValidateAuth enforces it there.
        required: false,
        encrypted: true,
        showWhen: { field: "authMode", equals: "apiKey" },
      },
      defaultAudience: {
        type: "string",
        label: "Default audience",
        description:
          "Name or ID of the audience customers are signed up to when they do not say which. " +
          "Leave empty if you have only one audience.",
        required: false,
      },
    });

    // Hay.chat's Mailchimp app: core resolves id/secret from the MAILCHIMP_CLIENT_*
    // server env and sends the registered callback. Mailchimp has no scopes.
    ctx.register.auth.oauth2({
      id: "mailchimp-oauth",
      label: "Connect with Mailchimp",
      authorizationUrl: OAUTH_AUTHORIZE_URL,
      tokenUrl: OAUTH_TOKEN_URL,
      clientId: ctx.config.field("clientId"),
      clientSecret: ctx.config.field("clientSecret"),
    });

    ctx.register.auth.apiKey({
      id: "mailchimp-apikey",
      label: "Mailchimp API key",
      configField: "apiKey",
    });

    globalCtx.logger.info("Mailchimp plugin config and auth registered");
  },

  /**
   * After the OAuth flow: read the account's data center (and name) once and
   * keep it with the token, so every start knows which API host to call.
   */
  async onConnected(ctx) {
    const connection = readConnection(ctx.config, ctx.auth);
    if (!connection || connection.mode !== "oauth") return {};
    try {
      const { dc, accountName } = await fetchMetadata(connection.token);
      return { credentials: { dc }, ...(accountName ? { account: { label: accountName } } : {}) };
    } catch (error) {
      ctx.logger.warn("Mailchimp connect: could not read the account metadata", {
        error: error instanceof Error ? error.message : String(error),
      });
      return {};
    }
  },

  /** Connection test: the API root (GET /3.0/), which needs a valid token on the right data center. */
  async onValidateAuth(ctx) {
    const mode = getAuthMode(ctx.config);
    const connection = readConnection(ctx.config, ctx.auth);
    if (!connection) {
      // Before the OAuth flow finishes there is no token yet; nothing to check.
      if (mode === "oauth") return true;
      throw new Error("The Mailchimp API key is required");
    }

    const dc = await resolveDc(connection);
    let response: Response;
    try {
      response = await fetch(`${apiBaseUrl(dc)}/?fields=account_name`, {
        headers: { Authorization: `Bearer ${connection.token}`, Accept: "application/json" },
        signal: AbortSignal.timeout(VALIDATE_TIMEOUT_MS),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Could not reach Mailchimp: ${message}`);
    }

    if (response.ok) return true;
    ctx.logger.warn("Mailchimp connection check failed", {
      status: response.status,
      mode: connection.mode,
    });
    throw new Error(validationError(response.status, connection.mode));
  },

  async onStart(ctx) {
    const connection = readConnection(ctx.config, ctx.auth);
    if (!connection) {
      ctx.logger.info(
        getAuthMode(ctx.config) === "oauth"
          ? "Mailchimp: not connected yet. Click Connect in the plugin settings. MCP not started."
          : "Mailchimp: API key not configured, MCP not started.",
      );
      return;
    }

    let dc: string;
    try {
      dc = await resolveDc(connection);
    } catch (error) {
      ctx.logger.warn("Mailchimp: could not determine the account's data center, MCP not started", {
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }

    const env: Record<string, string> = {
      MAILCHIMP_ACCESS_TOKEN: connection.token,
      MAILCHIMP_DC: dc,
    };
    const defaultAudience = ctx.config.getOptional<string>("defaultAudience");
    if (typeof defaultAudience === "string" && defaultAudience.trim()) {
      env.MAILCHIMP_DEFAULT_AUDIENCE = defaultAudience.trim();
    }

    await ctx.mcp.startLocalStdio({
      id: "mailchimp-mcp",
      command: "node",
      args: ["index.js"],
      cwd: "./mcp",
      env,
    });
    ctx.logger.info("Mailchimp MCP server started", { orgId: ctx.org.id });
  },

  // The platform restarts the MCP server on config changes; no state is held here.
  async onConfigUpdate(ctx) {
    ctx.logger.info("Mailchimp plugin config updated");
  },

  // The platform stops the MCP server; nothing else was opened.
  async onDisable(ctx) {
    ctx.logger.info("Mailchimp plugin disabled", { orgId: ctx.org.id });
  },
}));
