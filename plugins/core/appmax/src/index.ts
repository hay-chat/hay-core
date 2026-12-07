/**
 * Appmax plugin
 *
 * Appmax is a Brazilian payment gateway (card, Pix, boleto) used by
 * dropshipping stores and infoproduct sellers. The agent can read one order's
 * payment status to the customer who placed it, show a verified customer's
 * subscriptions with the order behind each charge, refund a card or Pix order
 * (held for approval as a `refund`) and follow that refund.
 *
 * What the public API does not offer, so the plugin does not either: listing
 * or searching orders (only GET /v1/orders/{id}), reading a tracking code
 * (it can only be written), and reading a Pix code or boleto link after the
 * payment was created. Boleto refunds are panel-only.
 *
 * Auth: the merchant generates a client ID and client secret for their store
 * in the Appmax panel (API → Credenciais) and pastes them. The bundled MCP
 * server exchanges them for a 1-hour bearer token with the OAuth2
 * client_credentials grant (no refresh token; it simply asks again). Nothing
 * comes from the server env.
 *
 * @see https://docs.appmax.com.br/guides/meus-tokens
 * @see https://docs.appmax.com.br/api-reference/introduction
 */

import { defineHayPlugin } from "@hay/plugin-sdk";

type Environment = "production" | "sandbox";

const HOSTS: Record<Environment, { auth: string; api: string }> = {
  production: { auth: "https://auth.appmax.com.br", api: "https://api.appmax.com.br" },
  sandbox: { auth: "https://auth.sandboxappmax.com.br", api: "https://api.sandboxappmax.com.br" },
};

/** onValidateAuth gives up on Appmax after this long. */
const VALIDATE_TIMEOUT_MS = 15000;

type ConfigReader = { getOptional<T>(key: string): T | undefined };

function settingsOf(
  config: ConfigReader,
): { clientId: string; clientSecret: string; environment: Environment } | null {
  const clientId = config.getOptional<string>("clientId")?.trim();
  const clientSecret = config.getOptional<string>("clientSecret")?.trim();
  if (!clientId || !clientSecret) return null;
  const environment: Environment =
    config.getOptional<string>("environment") === "sandbox" ? "sandbox" : "production";
  return { clientId, clientSecret, environment };
}

export default defineHayPlugin((globalCtx) => ({
  name: "Appmax",

  onInitialize(ctx) {
    globalCtx.logger.info("Initializing Appmax plugin");

    ctx.register.config({
      clientId: {
        type: "string",
        label: "Client ID",
        description:
          "In the Appmax panel open API → Credenciais and copy the Client ID of your store's card.",
        required: true,
        encrypted: false,
      },
      clientSecret: {
        type: "string",
        label: "Client Secret",
        description:
          "Shown only once, when the credentials are generated. If you lost it, use Gerar novo " +
          "secret on the store's card. Stored encrypted.",
        required: true,
        encrypted: true,
      },
      environment: {
        type: "string",
        label: "Environment",
        description:
          "Production for your live store. Sandbox only for credentials from the Appmax test " +
          "panel (breakingcode.sandboxappmax.com.br).",
        options: [
          { label: "Production", value: "production" },
          { label: "Sandbox (test)", value: "sandbox" },
        ],
        default: "production",
        advanced: true,
      },
    });

    // The store's own merchant credentials, exchanged server-to-server: modelled
    // as an API key whose secret half is clientSecret (its presence gates startup).
    ctx.register.auth.apiKey({
      id: "appmax-merchant",
      label: "Appmax merchant credentials",
      configField: "clientSecret",
    });
  },

  async onValidateAuth(ctx) {
    const settings = settingsOf(ctx.config);
    if (!settings) throw new Error("Client ID and Client Secret are both required.");
    const hosts = HOSTS[settings.environment];

    const tokenRes = await fetch(`${hosts.auth}/oauth2/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        client_id: settings.clientId,
        client_secret: settings.clientSecret,
      }).toString(),
      signal: AbortSignal.timeout(VALIDATE_TIMEOUT_MS),
    });
    const token = tokenRes.ok
      ? ((await tokenRes.json()) as { access_token?: string }).access_token
      : undefined;
    if (!token) {
      if (tokenRes.status >= 500 || tokenRes.status === 429) {
        throw new Error(`Could not reach Appmax (HTTP ${tokenRes.status}). Try again in a moment.`);
      }
      throw new Error(
        "Appmax rejected the Client ID or Client Secret. Copy them again from API → Credenciais " +
          "(the secret is only shown once; use Gerar novo secret if you lost it), and check the " +
          "environment matches the panel they came from.",
      );
    }

    // Cheapest authenticated read: the store these credentials belong to.
    const res = await fetch(`${hosts.api}/v1/merchant`, {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      signal: AbortSignal.timeout(VALIDATE_TIMEOUT_MS),
    });
    if (res.status === 401 || res.status === 403) {
      throw new Error(
        "Appmax accepted the credentials but they cannot read the store. Use the merchant " +
          "credentials from API → Credenciais, not an App Store app's credentials.",
      );
    }
    if (!res.ok) {
      throw new Error(`Could not reach Appmax (HTTP ${res.status}). Try again in a moment.`);
    }
    ctx.logger.info("Appmax credentials validated");
    return true;
  },

  async onStart(ctx) {
    if (!ctx.auth.get()) {
      ctx.logger.info("Appmax: not connected yet, MCP not started.");
      return;
    }
    const settings = settingsOf(ctx.config);
    if (!settings) {
      ctx.logger.warn("Appmax credentials incomplete, MCP server not started.");
      return;
    }

    await ctx.mcp.startLocalStdio({
      id: "appmax-mcp",
      command: "node",
      args: ["index.js"],
      cwd: "./mcp",
      env: {
        APPMAX_CLIENT_ID: settings.clientId,
        APPMAX_CLIENT_SECRET: settings.clientSecret,
        APPMAX_ENVIRONMENT: settings.environment,
      },
    });
    ctx.logger.info("Appmax MCP server started", { orgId: ctx.org.id });
  },

  async onConfigUpdate(ctx) {
    // The platform restarts the stdio MCP server with fresh env after this hook.
    ctx.logger.info("Appmax plugin config updated");
  },

  async onDisable(ctx) {
    ctx.logger.info("Appmax plugin disabled", { orgId: ctx.org.id });
  },
}));
