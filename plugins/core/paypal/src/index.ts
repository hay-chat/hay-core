/**
 * PayPal plugin — a payment provider on the Hay.chat payment_provider contract
 * (@hay/plugin-sdk/payment-provider), plus payer-email lookup, dispute status
 * and invoices.
 *
 * The agent can find the PayPal payment behind an order (by capture/order id,
 * store order number or the payer's email), say whether it was paid, refunded
 * or disputed, refund within what was paid (held for approval as a `refund`),
 * resend the payment link of an unpaid order or invoice to a verified customer,
 * and send a new invoice.
 *
 * Archetype A (local MCP over the REST API), not PayPal's hosted MCP server:
 * see README.md "Why not PayPal's hosted MCP server".
 *
 * Auth: each business creates a REST app in its own PayPal developer dashboard
 * and pastes the app's client ID and secret. The MCP server exchanges them for
 * an access token (OAuth 2.0 client credentials, POST /v1/oauth2/token) and
 * refreshes it itself. Acting on other merchants' accounts through one Hay.chat
 * app needs PayPal partner approval, which Hay.chat does not have.
 *
 * @see https://developer.paypal.com/api/rest/authentication/
 */

import { defineHayPlugin } from "@hay/plugin-sdk";

const PRODUCTION_HOST = "https://api-m.paypal.com";
const SANDBOX_HOST = "https://api-m.sandbox.paypal.com";

interface ConfigReader {
  getOptional<T>(key: string): T | undefined;
}

function stringOf(config: ConfigReader, key: string): string | null {
  const value = config.getOptional<string>(key);
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function sandboxOf(config: ConfigReader): boolean {
  const value = config.getOptional<boolean | string>("sandbox");
  return value === true || value === "true";
}

/** PayPal OAuth error bodies are `{ error, error_description }`. */
async function paypalMessage(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { error_description?: unknown; message?: unknown };
    const said = body.error_description ?? body.message;
    return typeof said === "string" ? said.slice(0, 300) : "";
  } catch {
    return "";
  }
}

export default defineHayPlugin((globalCtx) => ({
  name: "PayPal",

  onInitialize(ctx) {
    globalCtx.logger.info("Initializing PayPal plugin");

    ctx.register.config({
      clientId: {
        type: "string",
        label: "Client ID",
        description:
          "Client ID of the REST API app you created in the PayPal developer dashboard " +
          "(developer.paypal.com → Apps & Credentials).",
        required: true,
        encrypted: false,
      },
      clientSecret: {
        type: "string",
        label: "Secret",
        description: "Secret of the same PayPal REST API app.",
        required: true,
        encrypted: true,
      },
      sandbox: {
        type: "boolean",
        label: "Sandbox app",
        description:
          "Turn on when the client ID and secret come from the Sandbox tab of the developer " +
          "dashboard. Leave off for your live PayPal account.",
        default: false,
      },
    });

    ctx.register.auth.apiKey({
      id: "paypal-client-credentials",
      label: "PayPal REST app credentials",
      configField: "clientSecret",
    });
  },

  /** Connection test: exchange the client ID and secret for an access token. */
  async onValidateAuth(ctx) {
    const clientId = stringOf(ctx.config, "clientId");
    const clientSecret = stringOf(ctx.config, "clientSecret");
    if (!clientId || !clientSecret) throw new Error("Enter the client ID and secret of your PayPal app.");
    const sandbox = sandboxOf(ctx.config);

    let res: Response;
    try {
      res = await fetch(`${sandbox ? SANDBOX_HOST : PRODUCTION_HOST}/v1/oauth2/token`, {
        method: "POST",
        headers: {
          Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`,
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
        body: "grant_type=client_credentials",
      });
    } catch {
      throw new Error("Could not reach PayPal. Try again in a moment.");
    }
    if (res.ok) return true;
    if (res.status === 401) {
      throw new Error(
        `PayPal rejected the client ID and secret. Check that they are from the ` +
          `${sandbox ? "Sandbox" : "Live"} tab of the developer dashboard` +
          `${sandbox ? "" : " (or turn on Sandbox app for sandbox credentials)"}.`,
      );
    }
    if (res.status === 429) throw new Error("PayPal is limiting requests. Wait a minute and try again.");
    const said = await paypalMessage(res);
    throw new Error(
      `Could not reach PayPal (HTTP ${res.status})${said ? `: ${said}` : ""}. Try again in a moment.`,
    );
  },

  async onStart(ctx) {
    const clientId = stringOf(ctx.config, "clientId");
    const clientSecret = stringOf(ctx.config, "clientSecret");
    if (!clientId || !clientSecret || !ctx.auth.get()) {
      ctx.logger.info("PayPal: app credentials not configured yet, MCP not started.");
      return;
    }
    await ctx.mcp.startLocalStdio({
      id: "paypal-mcp",
      command: "node",
      args: ["index.js"],
      cwd: "./mcp",
      env: {
        PAYPAL_CLIENT_ID: clientId,
        PAYPAL_CLIENT_SECRET: clientSecret,
        PAYPAL_SANDBOX: sandboxOf(ctx.config) ? "true" : "false",
      },
    });
    ctx.logger.info("PayPal MCP server started", { orgId: ctx.org.id });
  },

  async onConfigUpdate(ctx) {
    // The platform restarts the stdio MCP server with fresh env after this hook.
    ctx.logger.info("PayPal plugin config updated");
  },

  async onDisable(ctx) {
    ctx.logger.info("PayPal plugin disabled", { orgId: ctx.org.id });
  },
}));
