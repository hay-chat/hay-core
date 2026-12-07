/**
 * Help Scout Plugin
 *
 * Connects a Help Scout account (Inbox API 2.0) so the agent can look customers
 * and their conversations up, hand a conversation to the team with a summary,
 * add notes, reply, assign, tag and change status, and (with the optional Docs
 * API key) search the help center. Spawns a local Node MCP server (./mcp/index.js).
 *
 * Two connection modes (`authMode`, see ./connection.ts): Hay.chat's Help Scout
 * app over OAuth (default when the server sets HELPSCOUT_CLIENT_ID), or the
 * merchant's own app with the Client Credentials flow.
 *
 * @see https://developer.helpscout.com/mailbox-api/
 * @see https://developer.helpscout.com/docs-api/
 */

import { defineHayPlugin } from "@hay/plugin-sdk";
import {
  AUTHORIZATION_URL,
  TOKEN_URL,
  checkDocsKey,
  checkInboxAccess,
  defaultAuthMode,
  getAuthMode,
  mintAppToken,
  readAccessToken,
  readString,
} from "./connection.js";

export default defineHayPlugin((globalCtx) => ({
  name: "Help Scout",

  onInitialize(ctx) {
    ctx.register.config({
      authMode: {
        type: "string",
        label: "Connection mode",
        description:
          "Connect with Help Scout: approve Hay.chat in your Help Scout account in one click. " +
          "Your own app: paste the App ID and App Secret of an app you created in Help Scout.",
        options: [
          { label: "Connect with Help Scout (recommended)", value: "oauth" },
          { label: "Your own Help Scout app", value: "app" },
        ],
        default: defaultAuthMode(),
      },
      clientId: {
        type: "string",
        label: "OAuth client ID",
        description: "Set by the Hay.chat server (HELPSCOUT_CLIENT_ID). Leave empty.",
        required: false,
        serverOnly: true,
        env: "HELPSCOUT_CLIENT_ID",
        showWhen: { field: "authMode", equals: "oauth" },
      },
      clientSecret: {
        type: "string",
        label: "OAuth client secret",
        description: "Set by the Hay.chat server (HELPSCOUT_CLIENT_SECRET). Leave empty.",
        required: false,
        encrypted: true,
        serverOnly: true,
        env: "HELPSCOUT_CLIENT_SECRET",
        showWhen: { field: "authMode", equals: "oauth" },
      },
      appId: {
        type: "string",
        label: "App ID",
        description:
          "App ID of the app you created in Help Scout (Your Profile → My Apps → Create My App).",
        // Required in app mode only; onValidateAuth enforces it there.
        required: false,
        showWhen: { field: "authMode", equals: "app" },
      },
      appSecret: {
        type: "string",
        label: "App Secret",
        description: "App Secret of the same app. Stored encrypted.",
        required: false,
        encrypted: true,
        showWhen: { field: "authMode", equals: "app" },
      },
      defaultMailbox: {
        type: "string",
        label: "Inbox for hand-offs",
        description:
          "Name or ID of the Help Scout inbox new conversations go to. Leave empty if you " +
          "have only one inbox.",
        required: false,
      },
      docsApiKey: {
        type: "string",
        label: "Docs API key (optional)",
        description:
          "Lets the agent search your Help Scout Docs articles. Find it in Help Scout under " +
          "Your Profile → Security and Access → Docs API. Leave empty to turn Docs search off.",
        required: false,
        encrypted: true,
      },
      docsSiteId: {
        type: "string",
        label: "Docs site ID",
        description: "Only search this Docs site. Leave empty to search all your sites.",
        required: false,
        advanced: true,
      },
    });

    // Hay.chat's Help Scout app: core resolves id/secret from the
    // HELPSCOUT_CLIENT_* server env. Help Scout has no scopes: the token acts
    // with the approving user's permissions.
    ctx.register.auth.oauth2({
      id: "help-scout-oauth",
      label: "Connect with Help Scout",
      authorizationUrl: AUTHORIZATION_URL,
      tokenUrl: TOKEN_URL,
      scopes: [],
      clientId: ctx.config.field("clientId"),
      clientSecret: ctx.config.field("clientSecret"),
    });

    // The merchant's own app: saving the secret runs the connection test.
    ctx.register.auth.apiKey({
      id: "help-scout-app",
      label: "Your Help Scout app",
      configField: "appSecret",
    });

    globalCtx.logger.info("Help Scout plugin config and auth registered");
  },

  async onValidateAuth(ctx) {
    const mode = getAuthMode(ctx.config);
    let token: string;
    if (mode === "oauth") {
      token = readAccessToken(ctx.config);
      // Before the OAuth flow finishes there is no token yet; nothing to check.
      if (!token) return true;
    } else {
      const appId = readString(ctx.config, "appId");
      const appSecret = readString(ctx.config, "appSecret");
      if (!appId || !appSecret) throw new Error("The App ID and App Secret are both required");
      token = await mintAppToken(appId, appSecret);
    }
    await checkInboxAccess(token, mode);

    const docsApiKey = readString(ctx.config, "docsApiKey");
    if (docsApiKey) await checkDocsKey(docsApiKey);
    return true;
  },

  async onStart(ctx) {
    const mode = getAuthMode(ctx.config);
    const env: Record<string, string> = {};
    if (mode === "oauth") {
      const token = readAccessToken(ctx.config);
      if (!token) {
        ctx.logger.info("Help Scout: not connected yet. Click Connect in the plugin settings.");
        return;
      }
      env.HELPSCOUT_ACCESS_TOKEN = token;
    } else {
      const appId = readString(ctx.config, "appId");
      const appSecret = readString(ctx.config, "appSecret");
      if (!appId || !appSecret) {
        ctx.logger.info("Help Scout: App ID or App Secret not configured, MCP not started.");
        return;
      }
      env.HELPSCOUT_APP_ID = appId;
      env.HELPSCOUT_APP_SECRET = appSecret;
    }

    const optional: Record<string, string> = {
      HELPSCOUT_DEFAULT_MAILBOX: readString(ctx.config, "defaultMailbox"),
      HELPSCOUT_DOCS_API_KEY: readString(ctx.config, "docsApiKey"),
      HELPSCOUT_DOCS_SITE_ID: readString(ctx.config, "docsSiteId"),
    };
    for (const [key, value] of Object.entries(optional)) if (value) env[key] = value;

    // TODO: the stdio server keeps the OAuth access token it was started with,
    // while Help Scout tokens last 2 days and a busy worker may live 20 hours.
    // A worker started late in a token's life can outlive it; the tools then
    // answer AUTH_FAILED until the worker is replaced. Needs an SDK way to hand
    // a refreshed token to a running stdio server (app mode re-mints itself).
    await ctx.mcp.startLocalStdio({
      id: "help-scout-mcp",
      command: "node",
      args: ["index.js"],
      cwd: "./mcp",
      env,
    });
    ctx.logger.info("Help Scout MCP server started", {
      orgId: ctx.org.id,
      mode,
      docsSearch: Boolean(optional.HELPSCOUT_DOCS_API_KEY),
    });
  },

  // The platform restarts the MCP server on config changes; no state is held here.
  async onConfigUpdate(ctx) {
    ctx.logger.info("Help Scout plugin config updated");
  },

  // The platform stops the MCP server; nothing else was opened.
  async onDisable(ctx) {
    ctx.logger.info("Help Scout plugin disabled", { orgId: ctx.org.id });
  },
}));
