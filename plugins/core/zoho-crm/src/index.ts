/**
 * Zoho CRM Plugin
 *
 * Connects a Zoho CRM account so the support agent can recognise who it is
 * talking to (contact or lead, company, deals), keep their details up to date,
 * turn a sales question into a lead, open or move a deal, write a note for the
 * team and create a follow-up task. Runs the bundled MCP server in ./mcp over
 * the Zoho CRM REST API v8.
 *
 * Connecting: Hay.chat's own Zoho app (API Console, server-based client with
 * Multi-DC enabled). Core runs the OAuth flow at the accounts server Zoho
 * names on the callback (the account's data center), keeps the token
 * response's `api_domain` and refreshes the 1-hour access token there. See
 * ./connection.ts.
 *
 * @see https://www.zoho.com/crm/developer/docs/api/v8/
 */

import { defineHayPlugin } from "@hay/plugin-sdk";
import {
  ACCOUNTS_SERVER_CALLBACK_PARAM,
  AUTHORIZATION_URL,
  OAUTH_SCOPES,
  TOKEN_URL,
  checkConnection,
  readConnection,
} from "./connection.js";

export default defineHayPlugin((globalCtx) => ({
  name: "Zoho CRM",

  onInitialize(ctx) {
    ctx.register.config({
      clientId: {
        type: "string",
        label: "OAuth client ID",
        description: "Set by the Hay.chat server (ZOHO_CRM_CLIENT_ID). Leave empty.",
        required: false,
        serverOnly: true,
        env: "ZOHO_CRM_CLIENT_ID",
      },
      clientSecret: {
        type: "string",
        label: "OAuth client secret",
        description: "Set by the Hay.chat server (ZOHO_CRM_CLIENT_SECRET). Leave empty.",
        required: false,
        encrypted: true,
        serverOnly: true,
        env: "ZOHO_CRM_CLIENT_SECRET",
      },
      leadSource: {
        type: "string",
        label: "Lead source",
        description:
          'Lead Source set on leads the agent creates from a chat, e.g. "Chat". Must be one of ' +
          "the Lead Source values in your Zoho CRM. Leave empty to set none.",
        required: false,
      },
      defaultPipeline: {
        type: "string",
        label: "Default pipeline",
        description:
          "Only if your Zoho CRM uses pipelines: the pipeline new deals go into, exactly as named " +
          "in Zoho.",
        required: false,
        advanced: true,
      },
    });

    // Hay.chat's Zoho app: core resolves id/secret from the ZOHO_CRM_CLIENT_*
    // server env. access_type=offline returns a refresh token; prompt=consent
    // returns one again on reconnect.
    ctx.register.auth.oauth2({
      id: "zoho-crm-oauth",
      label: "Connect with Zoho CRM",
      authorizationUrl: AUTHORIZATION_URL,
      tokenUrl: TOKEN_URL,
      scopes: OAUTH_SCOPES,
      scopeSeparator: ",",
      authorizationParams: { access_type: "offline", prompt: "consent" },
      // Zoho sends a user of another data center back with `accounts-server`
      // (e.g. https://accounts.zoho.eu): the code is exchanged, and the token
      // refreshed, on that server. Core accepts only the manifest's oauthHosts.
      tokenHostFromCallbackParam: ACCOUNTS_SERVER_CALLBACK_PARAM,
      clientId: ctx.config.field("clientId"),
      clientSecret: ctx.config.field("clientSecret"),
    });

    globalCtx.logger.info("Zoho CRM plugin config and auth registered");
  },

  /** Connection test: GET /crm/v8/org on the account's own data center. */
  async onValidateAuth(ctx) {
    const connection = readConnection(ctx.config, ctx.auth);
    if ("missing" in connection) {
      // Before the OAuth flow finishes there is no token yet; nothing to check.
      if (!ctx.auth.get()) return true;
      throw new Error(connection.missing);
    }
    try {
      await checkConnection(connection);
      return true;
    } catch (error) {
      ctx.logger.warn("Zoho CRM connection check failed");
      throw error;
    }
  },

  async onStart(ctx) {
    const connection = readConnection(ctx.config, ctx.auth);
    if ("missing" in connection) {
      ctx.logger.info(`Zoho CRM: ${connection.missing} MCP not started.`);
      return;
    }

    await ctx.mcp.startLocalStdio({
      id: "zoho-crm-mcp",
      command: "node",
      args: ["index.js"],
      cwd: "./mcp",
      // Read before every call: the 1-hour access token changes while the worker runs.
      env: () => {
        const current = readConnection(ctx.config, ctx.auth);
        if ("missing" in current) throw new Error(current.missing);
        const env: Record<string, string> = {
          ZOHO_CRM_API_DOMAIN: current.apiDomain,
          ZOHO_CRM_ACCESS_TOKEN: current.accessToken,
        };
        const leadSource = ctx.config.getOptional<string>("leadSource")?.trim();
        if (leadSource) env.ZOHO_CRM_LEAD_SOURCE = leadSource;
        const pipeline = ctx.config.getOptional<string>("defaultPipeline")?.trim();
        if (pipeline) env.ZOHO_CRM_DEFAULT_PIPELINE = pipeline;
        return env;
      },
    });
    ctx.logger.info("Zoho CRM MCP server started", { orgId: ctx.org.id });
  },

  // The platform restarts the MCP server on config changes; no state is held here.
  async onConfigUpdate(ctx) {
    ctx.logger.info("Zoho CRM plugin config updated");
  },

  // The platform stops the MCP server (and its child process); nothing else was opened.
  async onDisable(ctx) {
    ctx.logger.info("Zoho CRM plugin disabled", { orgId: ctx.org.id });
  },
}));
