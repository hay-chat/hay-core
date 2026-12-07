/**
 * Bling Plugin
 *
 * Connects a Bling ERP account (Brazilian SMB ERP: sales orders from every store
 * and marketplace, NF-e, logistics, stock) so the agent can answer order,
 * invoice, tracking and product questions. Spawns a local Node MCP server
 * (./mcp/index.js) over the Bling API v3.
 *
 * Auth: OAuth 2.0 only (API v3 has no API key). Hay.chat registers one Bling app
 * (Central de Extensões → Área do Integrador); its scopes are fixed on the app,
 * so none are sent with the authorize request. Core runs the flow, stores the
 * tokens and refreshes them (6 h access tokens, 30-day refresh tokens).
 *
 * TODO(core): Bling's token endpoint only accepts the client credentials as HTTP
 * Basic auth ("não é permitida a inserção destes parâmetros no body") and only
 * issues JWTs when the token request carries `enable-jwt: 1`. Core's code exchange
 * and refresh send client_id/client_secret in the form body and no extra headers,
 * so connecting fails until core supports both (see README, "Server setup").
 *
 * @see https://developer.bling.com.br/aplicativos
 */

import { defineHayPlugin } from "@hay/plugin-sdk";
import {
  API_BASE_URL,
  AUTHORIZE_URL,
  JWT_HEADER,
  TOKEN_URL,
  connectionError,
  readAccessToken,
} from "./connection.js";

const VALIDATE_TIMEOUT_MS = 15000;

export default defineHayPlugin((globalCtx) => ({
  name: "Bling",

  onInitialize(ctx) {
    ctx.register.config({
      clientId: {
        type: "string",
        label: "OAuth client ID",
        description: "Set by the Hay.chat server (BLING_OAUTH_CLIENT_ID). Leave empty.",
        required: false,
        serverOnly: true,
        env: "BLING_OAUTH_CLIENT_ID",
      },
      clientSecret: {
        type: "string",
        label: "OAuth client secret",
        description: "Set by the Hay.chat server (BLING_OAUTH_CLIENT_SECRET). Leave empty.",
        required: false,
        encrypted: true,
        serverOnly: true,
        env: "BLING_OAUTH_CLIENT_SECRET",
      },
      staleTrackingDays: {
        type: "number",
        label: "Stale tracking (days)",
        description:
          "Treat a shipped order as stuck when it has not been delivered after more than this " +
          "many days.",
        default: 5,
      },
    });

    ctx.register.auth.oauth2({
      id: "bling-oauth",
      label: "Connect with Bling",
      authorizationUrl: AUTHORIZE_URL,
      tokenUrl: TOKEN_URL,
      clientId: ctx.config.field("clientId"),
      clientSecret: ctx.config.field("clientSecret"),
    });

    globalCtx.logger.info("Bling plugin config and auth registered");
  },

  /**
   * Connection test: list one sales order, the permission every order tool needs
   * (an account check alone would pass for an app without the orders scope).
   */
  async onValidateAuth(ctx) {
    const token = readAccessToken(ctx.auth);
    // Before the OAuth flow finishes there is no token yet; nothing to check.
    if (!token) return true;

    let response: Response;
    try {
      response = await fetch(`${API_BASE_URL}/pedidos/vendas?pagina=1&limite=1`, {
        headers: { Authorization: `Bearer ${token}`, Accept: "application/json", ...JWT_HEADER },
        signal: AbortSignal.timeout(VALIDATE_TIMEOUT_MS),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Could not reach Bling: ${message}`);
    }
    if (response.ok) return true;
    ctx.logger.warn("Bling connection test failed", { status: response.status });
    throw new Error(connectionError(response.status));
  },

  async onStart(ctx) {
    const token = readAccessToken(ctx.auth);
    if (!token) {
      ctx.logger.info("Bling: not connected yet. Click Connect in the plugin settings. MCP not started.");
      return;
    }

    const env: Record<string, string> = { BLING_ACCESS_TOKEN: token };
    const staleDays = ctx.config.getOptional<number | string>("staleTrackingDays");
    if (staleDays !== undefined && staleDays !== null && staleDays !== "") {
      env.STALE_TRACKING_DOMESTIC_DAYS = String(staleDays);
    }

    // TODO(sdk): the stdio server keeps the token it was started with. Core
    // refreshes Bling's 6 h tokens and the worker pulls the new one, but a busy
    // worker can outlive the token (workers are recycled after up to 20 h). Until
    // the runner restarts stdio servers when the access token changes, a long
    // busy worker answers AUTH_FAILED after expiry (see README).
    await ctx.mcp.startLocalStdio({
      id: "bling-mcp",
      command: "node",
      args: ["index.js"],
      cwd: "./mcp",
      env,
    });
    ctx.logger.info("Bling MCP server started", { orgId: ctx.org.id });
  },

  // The platform restarts the MCP server on config changes; no state is held here.
  async onConfigUpdate(ctx) {
    ctx.logger.info("Bling plugin config updated");
  },

  // The platform stops the MCP server; nothing else was opened.
  async onDisable(ctx) {
    ctx.logger.info("Bling plugin disabled", { orgId: ctx.org.id });
  },
}));
