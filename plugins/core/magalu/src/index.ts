/**
 * Magalu plugin: tools for a support agent working for a Magalu marketplace
 * seller (archetype A, local bundled MCP server in ./mcp).
 *
 * The agent can look up the seller's orders, follow each delivery (package)
 * and its tracking, and read and answer the buyer's SAC tickets (protocolos).
 * It is not a channel: tickets do not arrive in Hay.chat as conversations.
 *
 * Auth is OAuth 2.0 authorization code through ID Magalu. The OAuth client is
 * Hay.chat's own: its client id/secret come from the server env
 * (MAGALU_CLIENT_ID / MAGALU_CLIENT_SECRET) through the `env` fallback of the
 * two config fields below. Core runs the flow, stores the tokens and refreshes
 * them (access tokens last at most 2 hours).
 *
 * @see https://developers.magalu.com/docs/first-steps/create-an-application/authentication-authorization
 */

import { defineHayPlugin } from "@hay/plugin-sdk";

const API_HOST = "https://api.magalu.com";

/**
 * Scopes the tools need, requested on the consent page on top of the client's
 * default scopes.
 * @see https://developers.magalu.com/docs/apis/orders/overview
 * @see https://developers.magalu.com/docs/apis/sac/overview
 */
const SCOPES = [
  "open:order-order-seller:read",
  "open:order-delivery-seller:read",
  "open:tickets-seller:read",
  "open:ticket-messages-seller:read",
  "open:ticket-messages-seller:write",
];

const DEFAULT_TICKET_AUTHOR = "Atendimento";

function accessTokenOf(ctx: {
  auth: { get: () => { credentials: Record<string, unknown> } | null };
}): string | null {
  const token = ctx.auth.get()?.credentials?.accessToken;
  return typeof token === "string" && token.trim() ? token.trim() : null;
}

export default defineHayPlugin((globalCtx) => ({
  name: "Magalu",

  onInitialize(ctx) {
    globalCtx.logger.info("Initializing Magalu plugin");

    ctx.register.config({
      ticketAuthorName: {
        type: "string",
        label: "Name on ticket replies",
        description:
          "The author name Magalu records on the replies the agent posts in SAC tickets, " +
          `for example your support team's name. Defaults to "${DEFAULT_TICKET_AUTHOR}".`,
        required: false,
        encrypted: false,
        advanced: true,
      },
      clientId: {
        type: "string",
        label: "OAuth client ID",
        description:
          "Set by the Hay.chat server (MAGALU_CLIENT_ID). Leave empty unless you run your own " +
          "Hay.chat server with your own ID Magalu client.",
        required: false,
        encrypted: false,
        // Only core runs the OAuth flow; the worker never needs it.
        serverOnly: true,
        advanced: true,
        env: "MAGALU_CLIENT_ID",
      },
      clientSecret: {
        type: "string",
        label: "OAuth client secret",
        description: "Set by the Hay.chat server (MAGALU_CLIENT_SECRET).",
        required: false,
        encrypted: true,
        serverOnly: true,
        advanced: true,
        env: "MAGALU_CLIENT_SECRET",
      },
    });

    // ID Magalu: the consent page is /login, and `choose_tenants=true` makes
    // the seller pick the store (legal entity) that grants access; without it
    // the consent applies to the person who logged in. The token endpoint
    // takes the standard form-encoded grants with the client credentials in
    // the body.
    ctx.register.auth.oauth2({
      id: "magalu-oauth",
      label: "Connect with Magalu",
      authorizationUrl: "https://id.magalu.com/login",
      tokenUrl: "https://id.magalu.com/oauth/token",
      scopes: SCOPES,
      authorizationParams: { choose_tenants: "true" },
      clientId: ctx.config.field("clientId"),
      clientSecret: ctx.config.field("clientSecret"),
    });
  },

  async onValidateAuth(ctx) {
    const token = accessTokenOf(ctx);
    // Before the OAuth flow finishes there is no token yet; nothing to check.
    if (!token) return true;
    const res = await fetch(`${API_HOST}/seller/v1/orders?_limit=1`, {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      signal: AbortSignal.timeout(15_000),
    });
    if (res.status === 401) {
      throw new Error("Magalu rejected the connection. Connect again.");
    }
    if (res.status === 403) {
      throw new Error(
        "Magalu refused access to this store's orders. Connect again with the store's login " +
          "(not a personal one), choose the store, and allow every permission asked.",
      );
    }
    if (!res.ok) {
      throw new Error(`Could not reach Magalu (HTTP ${res.status}). Try again in a moment.`);
    }
    return true;
  },

  async onStart(ctx) {
    if (!accessTokenOf(ctx)) {
      ctx.logger.info("Magalu: not connected yet, MCP not started.");
      return;
    }
    await ctx.mcp.startLocalStdio({
      id: "magalu-mcp",
      command: "node",
      args: ["index.js"],
      cwd: "./mcp",
      // Read before every call: the 2-hour access token changes while the worker runs.
      env: () => {
        const token = accessTokenOf(ctx);
        if (!token) {
          throw new Error("Magalu is not connected. Connect it again in the plugin settings.");
        }
        const author = ctx.config.getOptional<string>("ticketAuthorName")?.trim();
        return {
          MAGALU_ACCESS_TOKEN: token,
          MAGALU_TICKET_AUTHOR: author || DEFAULT_TICKET_AUTHOR,
        };
      },
    });
    ctx.logger.info("Magalu MCP server started");
  },

  async onConfigUpdate(ctx) {
    // The platform restarts the stdio MCP server with fresh env after this hook.
    ctx.logger.info("Magalu plugin config updated");
  },

  async onDisable(ctx) {
    ctx.logger.info("Magalu plugin disabled", { orgId: ctx.org.id });
  },
}));
