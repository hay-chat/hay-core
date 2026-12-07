/**
 * Mercado Livre plugin: tools for a support agent working for a Mercado Livre
 * seller (archetype A, local bundled MCP server in ./mcp).
 *
 * The agent can find the seller's sales, track Mercado Envios shipments,
 * answer pre-sale questions, look up listings, check claims and returns, and
 * read and reply to post-sale messages inside Mercado Livre's messaging rules
 * (see mcp/lib/messaging.js). It is not a channel: questions and messages do
 * not arrive in Hay.chat as conversations.
 *
 * Auth is OAuth only. The OAuth app is Hay.chat's own Mercado Livre
 * application: its client id/secret come from the server env
 * (MERCADOLIVRE_CLIENT_ID / MERCADOLIVRE_CLIENT_SECRET) through the `env`
 * fallback of the two config fields below. Core runs the flow, stores the
 * tokens and refreshes them: access tokens last 6 hours, refresh tokens are
 * single-use (each refresh returns a new one) and last 6 months.
 *
 * @see https://developers.mercadolivre.com.br/pt-br/autenticacao-e-autorizacao
 */

import { defineHayPlugin } from "@hay/plugin-sdk";

const API_HOST = "https://api.mercadolibre.com";

function accessTokenOf(ctx: {
  auth: { get: () => { credentials: Record<string, unknown> } | null };
}): string | null {
  const token = ctx.auth.get()?.credentials?.accessToken;
  return typeof token === "string" && token.trim() ? token.trim() : null;
}

export default defineHayPlugin((globalCtx) => ({
  name: "Mercado Livre",

  onInitialize(ctx) {
    globalCtx.logger.info("Initializing Mercado Livre plugin");

    ctx.register.config({
      clientId: {
        type: "string",
        label: "OAuth client ID (App ID)",
        description:
          "Set by the Hay.chat server (MERCADOLIVRE_CLIENT_ID). Leave empty unless you run your " +
          "own Hay.chat server with your own Mercado Livre application.",
        required: false,
        encrypted: false,
        // Only core runs the OAuth flow; the worker never needs it.
        serverOnly: true,
        advanced: true,
        env: "MERCADOLIVRE_CLIENT_ID",
      },
      clientSecret: {
        type: "string",
        label: "OAuth client secret (Secret Key)",
        description: "Set by the Hay.chat server (MERCADOLIVRE_CLIENT_SECRET).",
        required: false,
        encrypted: true,
        serverOnly: true,
        advanced: true,
        env: "MERCADOLIVRE_CLIENT_SECRET",
      },
    });

    // Mercado Livre takes no scope parameter: permissions (read, write,
    // offline_access) are set on the application. Core always adds PKCE;
    // enable PKCE on the application so the code_verifier is checked.
    // The authorization page is per country; this is Brazil's.
    ctx.register.auth.oauth2({
      id: "mercado-livre-oauth",
      label: "Connect with Mercado Livre",
      authorizationUrl: "https://auth.mercadolivre.com.br/authorization",
      tokenUrl: `${API_HOST}/oauth/token`,
      scopes: [],
      clientId: ctx.config.field("clientId"),
      clientSecret: ctx.config.field("clientSecret"),
    });
  },

  async onValidateAuth(ctx) {
    const token = accessTokenOf(ctx);
    // Before the OAuth flow finishes there is no token yet; nothing to check.
    if (!token) return true;
    const res = await fetch(`${API_HOST}/users/me`, {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
    });
    if (res.status === 401) {
      throw new Error("Mercado Livre rejected the connection. Connect again.");
    }
    if (res.status === 403) {
      throw new Error(
        "Mercado Livre refused access to this account. Connect with the seller's main account " +
          "(not an operator/collaborator login) and check the account has no pending verification.",
      );
    }
    if (!res.ok) {
      throw new Error(`Could not reach Mercado Livre (HTTP ${res.status}). Try again in a moment.`);
    }
    return true;
  },

  async onStart(ctx) {
    const token = accessTokenOf(ctx);
    if (!token) {
      ctx.logger.info("Mercado Livre: not connected yet, MCP not started.");
      return;
    }
    await ctx.mcp.startLocalStdio({
      id: "mercado-livre-mcp",
      command: "node",
      args: ["index.js"],
      cwd: "./mcp",
      // Read before every call: the 6-hour access token changes while the worker runs.
      env: () => {
        const current = accessTokenOf(ctx);
        if (!current) {
          throw new Error("Mercado Livre is not connected. Connect it again in the plugin settings.");
        }
        return { MERCADOLIVRE_ACCESS_TOKEN: current };
      },
    });
    ctx.logger.info("Mercado Livre MCP server started");
  },

  async onConfigUpdate(ctx) {
    // The platform restarts the stdio MCP server with fresh env after this hook.
    ctx.logger.info("Mercado Livre plugin config updated");
  },

  async onDisable(ctx) {
    ctx.logger.info("Mercado Livre plugin disabled", { orgId: ctx.org.id });
  },
}));
