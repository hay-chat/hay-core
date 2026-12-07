/**
 * Eduzz plugin
 *
 * Connects an Eduzz producer account (Brazilian platform for courses, ebooks,
 * memberships and events) so the agent can find a buyer's purchases, explain
 * the payment (Pix, boleto, card) and refund state, check subscriptions and
 * the next charge, send the change-card email, cancel a subscription (held for
 * approval) and list products. Eduzz's public API has no refund endpoint, so
 * refunds stay with the producer's team.
 *
 * Auth: the producer creates an app in the Eduzz developer console
 * (console.eduzz.com → Meus Aplicativos → Novo Aplicativo) with the MyEduzz
 * read scopes plus myeduzz_subscriptions_write, and pastes its client ID and
 * client secret. The bundled MCP server exchanges them for a bearer token with
 * the OAuth2 client_credentials grant, which acts on the app owner's own
 * account. Each producer has their own app, so nothing comes from the server env.
 *
 * @see https://developers.eduzz.com/docs/api/create-app
 * @see https://developers.eduzz.com/docs/api/app-token
 */

import { defineHayPlugin } from "@hay/plugin-sdk";

const TOKEN_URL = "https://accounts-api.eduzz.com/oauth/token";
const API_BASE = "https://api.eduzz.com";

type ConfigReader = { getOptional<T>(key: string): T | undefined };

function credentialsOf(config: ConfigReader): { clientId: string; clientSecret: string } | null {
  const clientId = config.getOptional<string>("clientId")?.trim();
  const clientSecret = config.getOptional<string>("clientSecret")?.trim();
  if (!clientId || !clientSecret) return null;
  return { clientId, clientSecret };
}

export default defineHayPlugin((globalCtx) => ({
  name: "Eduzz",

  onInitialize(ctx) {
    globalCtx.logger.info("Initializing Eduzz plugin");

    ctx.register.config({
      clientId: {
        type: "string",
        label: "Client ID",
        description:
          "From console.eduzz.com: Meus Aplicativos → Novo Aplicativo. Copy the app's Client ID.",
        required: true,
        encrypted: false,
      },
      clientSecret: {
        type: "string",
        label: "Client Secret",
        description: "The Client Secret shown when you created the same app. Stored encrypted.",
        required: true,
        encrypted: true,
      },
    });

    // The producer's own app credentials, exchanged server-to-server: modelled
    // as an API key whose secret half is clientSecret (its presence gates startup).
    ctx.register.auth.apiKey({
      id: "eduzz-app",
      label: "Eduzz app credentials",
      configField: "clientSecret",
    });
  },

  async onValidateAuth(ctx) {
    const creds = credentialsOf(ctx.config);
    if (!creds) throw new Error("Client ID and client secret are both required");

    const tokenRes = await fetch(TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        grant_type: "client_credentials",
        client_id: creds.clientId,
        client_secret: creds.clientSecret,
      }),
    });
    const token = tokenRes.ok
      ? ((await tokenRes.json()) as { access_token?: string }).access_token
      : undefined;
    if (!token) {
      if (tokenRes.status >= 500 || tokenRes.status === 429) {
        throw new Error(`Could not reach Eduzz (HTTP ${tokenRes.status}). Try again in a moment.`);
      }
      throw new Error("Eduzz rejected the client ID or client secret. Check the app credentials.");
    }

    // The cheapest call that needs a MyEduzz scope: proves the app can read sales data.
    const res = await fetch(`${API_BASE}/myeduzz/v1/products?page=1&itemsPerPage=1`, {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
    });
    if (res.status === 401 || res.status === 403) {
      throw new Error(
        "Eduzz accepted the app but it cannot read your products. Add the scopes " +
          "myeduzz_sales_read, myeduzz_subscriptions_read, myeduzz_subscriptions_write and " +
          "myeduzz_products_read to the app in console.eduzz.com, then save again.",
      );
    }
    if (!res.ok) {
      throw new Error(`Could not reach Eduzz (HTTP ${res.status}). Try again in a moment.`);
    }
    ctx.logger.info("Eduzz credentials validated");
    return true;
  },

  async onStart(ctx) {
    if (!ctx.auth.get()) {
      ctx.logger.info("Eduzz: not connected yet, MCP not started.");
      return;
    }
    const creds = credentialsOf(ctx.config);
    if (!creds) {
      ctx.logger.warn("Eduzz credentials incomplete, MCP server not started.");
      return;
    }

    await ctx.mcp.startLocalStdio({
      id: "eduzz-mcp",
      command: "node",
      args: ["index.js"],
      cwd: "./mcp",
      env: {
        EDUZZ_CLIENT_ID: creds.clientId,
        EDUZZ_CLIENT_SECRET: creds.clientSecret,
      },
    });
    ctx.logger.info("Eduzz MCP server started", { orgId: ctx.org.id });
  },

  async onConfigUpdate(ctx) {
    // The platform restarts the stdio MCP server with fresh env after this hook.
    ctx.logger.info("Eduzz plugin config updated");
  },

  async onDisable(ctx) {
    ctx.logger.info("Eduzz plugin disabled", { orgId: ctx.org.id });
  },
}));
