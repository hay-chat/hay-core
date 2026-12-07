/**
 * Olist ERP Plugin (formerly Tiny ERP)
 *
 * Connects an Olist ERP account so the agent can answer order, invoice (nota
 * fiscal), tracking, product/stock and registration questions, add an internal
 * note to an order and update the customer's own contact details. Runs the
 * bundled MCP server in ./mcp (API v3, see ./connection.ts for auth).
 *
 * Connecting: API v3 only has private apps, so each merchant creates an app in
 * their ERP (Configurações → Aplicativos), sets Hay.chat's OAuth redirect URL
 * there and pastes the app's client ID and secret here. Core then runs the
 * OAuth flow and refreshes the 4-hour access tokens.
 *
 * @see https://api-docs.erp.olist.com/documentacao/comecando/criando-um-aplicativo
 */

import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineHayPlugin } from "@hay/plugin-sdk";
import { AUTHORIZATION_URL, OAUTH_SCOPES, TOKEN_URL, checkConnection } from "./connection.js";
import { tokenBoundMcpServer } from "./mcp-process.js";

const MCP_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "mcp");

interface AuthReader {
  get(): { credentials: Record<string, unknown> } | null;
}

function accessTokenOf(auth: AuthReader): string | null {
  const token = auth.get()?.credentials?.accessToken;
  return typeof token === "string" && token.trim() ? token.trim() : null;
}

export default defineHayPlugin((globalCtx) => ({
  name: "Olist ERP",

  onInitialize(ctx) {
    ctx.register.config({
      clientId: {
        type: "string",
        label: "Client ID",
        description:
          "From the app you created in Olist ERP under Configurações → Aplicativos (Chaves de " +
          "acesso).",
        required: true,
        env: "OLIST_ERP_CLIENT_ID",
      },
      clientSecret: {
        type: "string",
        label: "Client Secret",
        description: "From the same app in Olist ERP. Stored encrypted.",
        required: true,
        encrypted: true,
        env: "OLIST_ERP_CLIENT_SECRET",
      },
      staleTrackingDays: {
        type: "number",
        label: "Stale tracking (days)",
        description:
          "Treat a shipped order as stuck when it has not been delivered after more than this " +
          "many days.",
        default: 5,
        advanced: true,
      },
    });

    // The merchant's own private app: core reads its id/secret from the fields
    // above, sends the user to Olist's login and stores and refreshes the tokens.
    ctx.register.auth.oauth2({
      id: "olist-erp-oauth",
      label: "Connect with Olist ERP",
      authorizationUrl: AUTHORIZATION_URL,
      tokenUrl: TOKEN_URL,
      scopes: OAUTH_SCOPES,
      clientId: ctx.config.field("clientId"),
      clientSecret: ctx.config.field("clientSecret"),
    });

    globalCtx.logger.info("Olist ERP plugin config and auth registered");
  },

  /** Connection test: read the company account, which any connected app can do. */
  async onValidateAuth(ctx) {
    const token = accessTokenOf(ctx.auth);
    // Before the OAuth flow finishes there is no token yet; nothing to check.
    if (!token) return true;
    try {
      await checkConnection(token);
      return true;
    } catch (error) {
      ctx.logger.warn("Olist ERP connection check failed");
      throw error;
    }
  },

  async onStart(ctx) {
    if (!accessTokenOf(ctx.auth)) {
      ctx.logger.info(
        "Olist ERP: not connected yet. Add the app's client ID and secret, then click Connect. " +
          "MCP not started.",
      );
      return;
    }

    const env: Record<string, string> = {};
    const staleDays = ctx.config.getOptional<number | string>("staleTrackingDays");
    if (staleDays !== undefined && staleDays !== null && staleDays !== "") {
      env.STALE_TRACKING_DOMESTIC_DAYS = String(staleDays);
    }

    await ctx.mcp.startLocal("olist-erp-mcp", (mcpCtx) =>
      tokenBoundMcpServer({
        cwd: MCP_DIR,
        getToken: () => accessTokenOf(mcpCtx.auth),
        env,
        logger: mcpCtx.logger,
      }),
    );
    ctx.logger.info("Olist ERP MCP server started", { orgId: ctx.org.id });
  },

  // The platform restarts the MCP server on config changes; no state is held here.
  async onConfigUpdate(ctx) {
    ctx.logger.info("Olist ERP plugin config updated");
  },

  // The platform stops the MCP server (and its child process); nothing else was opened.
  async onDisable(ctx) {
    ctx.logger.info("Olist ERP plugin disabled", { orgId: ctx.org.id });
  },
}));
