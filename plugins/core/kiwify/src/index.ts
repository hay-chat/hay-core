/**
 * Kiwify plugin
 *
 * Connects a Kiwify account (Brazilian checkout for courses, memberships,
 * ebooks and events) so the agent can find a buyer's purchases, explain the
 * payment (Pix, boleto, card) and product access, check subscription charges
 * and Parcelado plans, list products, and refund a sale (held for approval).
 *
 * Auth: the producer creates an API key in Kiwify (Apps → API → Criar API Key)
 * and pastes its client ID, client secret and account ID. The bundled MCP
 * server exchanges them for a bearer token at POST /v1/oauth/token (OAuth
 * client credentials) and sends the account ID as x-kiwify-account-id.
 * Each Kiwify account has its own key, so nothing comes from the server env.
 *
 * @see https://docs.kiwify.com.br/api-reference/general.md
 * @see https://docs.kiwify.com.br/api-reference/auth/oauth.md
 */

import { defineHayPlugin } from "@hay/plugin-sdk";

const API_BASE = "https://public-api.kiwify.com/v1";

export default defineHayPlugin((globalCtx) => ({
  name: "Kiwify",

  onInitialize(ctx) {
    globalCtx.logger.info("Initializing Kiwify plugin");

    ctx.register.config({
      clientId: {
        type: "string",
        label: "Client ID",
        description:
          "From your Kiwify dashboard: Apps → API → Criar API Key. Copy the client ID of the key.",
        required: true,
        encrypted: false,
      },
      clientSecret: {
        type: "string",
        label: "Client Secret",
        description: "The client secret of the same API key. Stored encrypted.",
        required: true,
        encrypted: true,
      },
      accountId: {
        type: "string",
        label: "Account ID",
        description: "Your Kiwify account ID, shown on the same page as the API key.",
        required: true,
        encrypted: false,
      },
    });

    // Client credentials pasted by the producer: modelled as an API key whose
    // secret half is clientSecret (its presence gates startup).
    ctx.register.auth.apiKey({
      id: "kiwify-apikey",
      label: "Kiwify API key",
      configField: "clientSecret",
    });
  },

  async onValidateAuth(ctx) {
    const clientId = ctx.config.getOptional<string>("clientId")?.trim();
    const clientSecret = ctx.config.getOptional<string>("clientSecret")?.trim();
    const accountId = ctx.config.getOptional<string>("accountId")?.trim();
    if (!clientId || !clientSecret || !accountId) {
      throw new Error("Client ID, client secret and account ID are all required");
    }

    const tokenRes = await fetch(`${API_BASE}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret }).toString(),
    });
    const token = tokenRes.ok
      ? ((await tokenRes.json()) as { access_token?: string }).access_token
      : undefined;
    if (!token) {
      if (tokenRes.status >= 500 || tokenRes.status === 429) {
        throw new Error(`Could not reach Kiwify (HTTP ${tokenRes.status}). Try again in a moment.`);
      }
      throw new Error("Kiwify rejected the client ID or client secret. Check the API key.");
    }

    // Products is the cheapest call that also checks the account ID.
    const res = await fetch(`${API_BASE}/products?page_size=1&page_number=1`, {
      headers: {
        Authorization: `Bearer ${token}`,
        "x-kiwify-account-id": accountId,
        Accept: "application/json",
      },
    });
    if (res.status === 400 || res.status === 401 || res.status === 403) {
      throw new Error(
        "Kiwify accepted the API key but not this account ID, or the key cannot read products. " +
          "Check the account ID and the key's permissions.",
      );
    }
    if (!res.ok) {
      throw new Error(`Could not reach Kiwify (HTTP ${res.status}). Try again in a moment.`);
    }
    ctx.logger.info("Kiwify credentials validated");
    return true;
  },

  async onStart(ctx) {
    if (!ctx.auth.get()) {
      ctx.logger.info("Kiwify: not connected yet, MCP not started.");
      return;
    }
    const clientId = ctx.config.getOptional<string>("clientId")?.trim();
    const clientSecret = ctx.config.getOptional<string>("clientSecret")?.trim();
    const accountId = ctx.config.getOptional<string>("accountId")?.trim();
    if (!clientId || !clientSecret || !accountId) {
      ctx.logger.warn("Kiwify credentials incomplete, MCP server not started.");
      return;
    }

    await ctx.mcp.startLocalStdio({
      id: "kiwify-mcp",
      command: "node",
      args: ["index.js"],
      cwd: "./mcp",
      env: {
        KIWIFY_CLIENT_ID: clientId,
        KIWIFY_CLIENT_SECRET: clientSecret,
        KIWIFY_ACCOUNT_ID: accountId,
      },
    });
    ctx.logger.info("Kiwify MCP server started", { orgId: ctx.org.id });
  },

  async onConfigUpdate(ctx) {
    // The platform restarts the stdio MCP server with fresh env after this hook.
    ctx.logger.info("Kiwify plugin config updated");
  },

  async onDisable(ctx) {
    ctx.logger.info("Kiwify plugin disabled", { orgId: ctx.org.id });
  },
}));
