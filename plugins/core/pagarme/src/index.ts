/**
 * Pagar.me plugin — a payment provider on the Hay.chat payment_provider
 * contract (@hay/plugin-sdk/payment-provider), next to Mercado Pago.
 *
 * The agent can find the charge behind a store order (Pix, boleto or card),
 * resend an unpaid Pix code or boleto after the shopper's email or phone
 * matches the customer on the charge, refund within what was paid (held for
 * approval as a `refund`), report refund status honestly (a Pix or boleto
 * refund Pagar.me has not confirmed is `pending`), and look up the verified
 * customer's charges.
 *
 * Auth: Pagar.me API v5 takes the account's secret key (sk_… / sk_test_…) as
 * the HTTP Basic user with an empty password. Pagar.me offers no merchant
 * OAuth for API v5, so the merchant pastes the key (payment-provider rule 8:
 * OAuth wherever the provider offers it).
 *
 * @see https://docs.pagar.me/reference/autenticação-2
 */

import { defineHayPlugin } from "@hay/plugin-sdk";

const API_BASE = "https://api.pagar.me/core/v5";

function basicAuth(secretKey: string): string {
  return `Basic ${Buffer.from(`${secretKey}:`).toString("base64")}`;
}

export default defineHayPlugin((globalCtx) => ({
  name: "Pagar.me",

  onInitialize(ctx) {
    globalCtx.logger.info("Initializing Pagar.me plugin");

    ctx.register.config({
      secretKey: {
        type: "string",
        label: "Secret key",
        description:
          "Your Pagar.me secret key (starts with sk_, or sk_test_ for the test account). In the " +
          "Pagar.me dashboard go to Desenvolvimento → Chaves.",
        required: true,
        encrypted: true,
      },
    });

    ctx.register.auth.apiKey({
      id: "pagarme-secret-key",
      label: "Pagar.me secret key",
      configField: "secretKey",
    });
  },

  async onValidateAuth(ctx) {
    const secretKey = ctx.config.getOptional<string>("secretKey")?.trim();
    if (!secretKey) throw new Error("Paste your Pagar.me secret key first.");
    if (!/^sk_/.test(secretKey)) {
      throw new Error(
        "That is not a Pagar.me secret key: it starts with sk_ (the public key, pk_, does not work).",
      );
    }
    // Cheapest authenticated read: one charge from the list.
    const res = await fetch(`${API_BASE}/charges?size=1`, {
      headers: { Authorization: basicAuth(secretKey), Accept: "application/json" },
    });
    if (res.status === 401) {
      throw new Error(
        "Pagar.me rejected the secret key. Copy it again from Desenvolvimento → Chaves.",
      );
    }
    if (res.status === 403) {
      throw new Error(
        "Pagar.me blocked the request (IP or domain allowlist on the account). Allow Hay.chat's " +
          "servers in the Pagar.me dashboard, or remove the restriction.",
      );
    }
    if (!res.ok) {
      throw new Error(`Could not reach Pagar.me (HTTP ${res.status}). Try again in a moment.`);
    }
    return true;
  },

  async onStart(ctx) {
    const secretKey = ctx.config.getOptional<string>("secretKey")?.trim();
    if (!ctx.auth.get() || !secretKey) {
      ctx.logger.info("Pagar.me: no secret key yet, MCP not started.");
      return;
    }
    await ctx.mcp.startLocalStdio({
      id: "pagarme-mcp",
      command: "node",
      args: ["index.js"],
      cwd: "./mcp",
      env: { PAGARME_SECRET_KEY: secretKey },
    });
    ctx.logger.info("Pagar.me MCP server started");
  },

  async onConfigUpdate(ctx) {
    // The platform restarts the stdio MCP server with fresh env after this hook.
    ctx.logger.info("Pagar.me plugin config updated");
  },

  async onDisable(ctx) {
    ctx.logger.info("Pagar.me plugin disabled", { orgId: ctx.org.id });
  },
}));
