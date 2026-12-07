/**
 * Conta Azul Plugin
 *
 * Connects a Conta Azul account (Brazilian finance/ERP for small businesses:
 * customers, sales, receivables with boleto/Pix charges, products and services)
 * so the agent can answer "what did I buy", "do I owe anything", "send me the
 * boleto" and catalog questions. Spawns a local Node MCP server (./mcp/index.js)
 * over the current public API (api-v2.contaazul.com); every tool only reads.
 *
 * Auth: OAuth 2.0 authorization code only. Hay.chat registers one production app
 * in Conta Azul's Developer Portal (one app serves many companies); core runs the
 * flow, stores the tokens and refreshes them (1 h access tokens, rotating refresh
 * tokens).
 *
 * TODO(core): Conta Azul's token endpoint takes the client credentials as HTTP
 * Basic auth (`Authorization: Basic base64(client_id:client_secret)`), on the code
 * exchange and on refresh. Core sends them only in the form body, so connecting
 * fails until core can send Basic auth for this plugin (see README, "Known gaps").
 *
 * @see https://developers.contaazul.com/auth
 */

import { defineHayPlugin } from "@hay/plugin-sdk";
import {
  AUTHORIZATION_URL,
  OAUTH_SCOPES,
  TOKEN_URL,
  checkConnection,
  readAccessToken,
} from "./connection.js";

export default defineHayPlugin((globalCtx) => ({
  name: "Conta Azul",

  onInitialize(ctx) {
    ctx.register.config({
      clientId: {
        type: "string",
        label: "OAuth client ID",
        description: "Set by the Hay.chat server (CONTA_AZUL_CLIENT_ID). Leave empty.",
        required: false,
        serverOnly: true,
        env: "CONTA_AZUL_CLIENT_ID",
      },
      clientSecret: {
        type: "string",
        label: "OAuth client secret",
        description: "Set by the Hay.chat server (CONTA_AZUL_CLIENT_SECRET). Leave empty.",
        required: false,
        encrypted: true,
        serverOnly: true,
        env: "CONTA_AZUL_CLIENT_SECRET",
      },
    });

    ctx.register.auth.oauth2({
      id: "conta-azul-oauth",
      label: "Connect with Conta Azul",
      authorizationUrl: AUTHORIZATION_URL,
      tokenUrl: TOKEN_URL,
      scopes: OAUTH_SCOPES,
      clientId: ctx.config.field("clientId"),
      clientSecret: ctx.config.field("clientSecret"),
      // Conta Azul documents HTTP Basic client authentication for exchange and refresh.
      tokenEndpointAuth: "basic",
    });

    globalCtx.logger.info("Conta Azul plugin config and auth registered");
  },

  /** Connection test: read the connected company, which any connected app can do. */
  async onValidateAuth(ctx) {
    const token = readAccessToken(ctx.auth);
    // Before the OAuth flow finishes there is no token yet; nothing to check.
    if (!token) return true;
    try {
      await checkConnection(token);
      return true;
    } catch (error) {
      ctx.logger.warn("Conta Azul connection check failed");
      throw error;
    }
  },

  async onStart(ctx) {
    if (!readAccessToken(ctx.auth)) {
      ctx.logger.info("Conta Azul: not connected yet. Click Connect in the plugin settings. MCP not started.");
      return;
    }

    await ctx.mcp.startLocalStdio({
      id: "conta-azul-mcp",
      command: "node",
      args: ["index.js"],
      cwd: "./mcp",
      // Read before every call: the 1-hour access token changes while the worker runs.
      env: () => {
        const token = readAccessToken(ctx.auth);
        if (!token) {
          throw new Error("Conta Azul is not connected. Connect it again in the plugin settings.");
        }
        return { CONTA_AZUL_ACCESS_TOKEN: token };
      },
    });
    ctx.logger.info("Conta Azul MCP server started", { orgId: ctx.org.id });
  },

  // The platform restarts the MCP server on config changes; no state is held here.
  async onConfigUpdate(ctx) {
    ctx.logger.info("Conta Azul plugin config updated");
  },

  // The platform stops the MCP server (and its child process); nothing else was opened.
  async onDisable(ctx) {
    ctx.logger.info("Conta Azul plugin disabled", { orgId: ctx.org.id });
  },
}));
