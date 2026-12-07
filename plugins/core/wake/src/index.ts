/**
 * Wake Commerce plugin.
 *
 * Connects a Wake Commerce store (formerly Fbits, part of LWSA; https://wake.tech) so the
 * agent can find the customer, list their orders, explain an order's status, items, payment,
 * tracking and nota fiscal, and search products with price and stock. Read-only.
 *
 * Authentication (https://wakecommerce.readme.io/docs/autenticacao-e-criacao-do-token):
 * the merchant creates an API token in the Wake admin (Configurações → Integrações → Tokens),
 * ticking the resources it may read. Every request to https://api.fbits.net carries
 * `Authorization: Basic <token>` (the OpenAPI security scheme: an Authorization header with
 * `x-bearer-format: basic`). The token does not expire, so there is no refresh step.
 *
 * Spawns a local Node MCP server (./mcp/index.js).
 */

import { defineHayPlugin } from "@hay/plugin-sdk";

const API_BASE = "https://api.fbits.net";

type ConfigReader = { getOptional: <T = unknown>(key: string) => T | undefined };

function trimmed(config: ConfigReader, key: string): string | undefined {
  const value = config.getOptional<string>(key);
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** Stale-tracking threshold → MCP env (the MCP falls back to the SDK default). */
function staleTrackingEnv(config: ConfigReader): Record<string, string> {
  const days = config.getOptional<number | string>("staleTrackingDomesticDays");
  return days !== undefined && days !== null && days !== ""
    ? { STALE_TRACKING_DOMESTIC_DAYS: String(days) }
    : {};
}

export default defineHayPlugin((globalCtx) => ({
  name: "Wake Commerce",

  onInitialize(ctx) {
    globalCtx.logger.info("Initializing Wake Commerce plugin");

    ctx.register.config({
      apiToken: {
        type: "string",
        label: "API token",
        description:
          "Your store's API token. In the Wake Commerce admin open Configurações → Integrações → " +
          "Tokens, click Adicionar Token, name it Hay.chat, tick read access to Pedidos, Usuários " +
          "and Produtos, save and copy the token. Treated as a secret.",
        required: true,
        encrypted: true,
      },
      staleTrackingDomesticDays: {
        type: "number",
        label: "Stale tracking (days)",
        description:
          "Treat a shipment as stuck when it shipped more than this many days ago and is not delivered.",
        default: 5,
        advanced: true,
      },
    });

    ctx.register.auth.apiKey({
      id: "wake-apitoken",
      label: "Wake Commerce API token",
      configField: "apiToken",
    });
  },

  async onValidateAuth(ctx) {
    const apiToken = trimmed(ctx.config, "apiToken");
    if (!apiToken) {
      throw new Error("Paste your store's API token from Configurações → Integrações → Tokens.");
    }

    let response: Response;
    try {
      // The order status list is read by every order tool and is small.
      response = await fetch(`${API_BASE}/situacoesPedido`, {
        headers: { Authorization: `Basic ${apiToken}`, Accept: "application/json" },
        signal: AbortSignal.timeout(15000),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      ctx.logger.error("Wake Commerce unreachable during validation", { error: message });
      throw new Error("Could not reach Wake Commerce. Try again in a moment.");
    }

    if (response.ok) return true;
    ctx.logger.error("Wake Commerce rejected the token", { status: response.status });
    if (response.status === 401 || response.status === 403) {
      throw new Error(
        "Wake Commerce refused the API token. Check that you copied the whole token from " +
          "Configurações → Integrações → Tokens and that it has read access to Pedidos, " +
          "Usuários and Produtos.",
      );
    }
    if (response.status === 429) {
      throw new Error("Wake Commerce is limiting requests right now. Wait a minute and try again.");
    }
    throw new Error(`Wake Commerce answered with HTTP ${response.status}. Try again later.`);
  },

  async onStart(ctx) {
    if (!ctx.auth.get()) {
      ctx.logger.info("Wake Commerce not connected yet: MCP tools are not available.");
      return;
    }
    const apiToken = trimmed(ctx.config, "apiToken");
    if (!apiToken) {
      ctx.logger.warn("Wake Commerce API token missing: MCP server not started.");
      return;
    }

    await ctx.mcp.startLocalStdio({
      id: "wake-mcp",
      command: "node",
      args: ["index.js"],
      cwd: "./mcp",
      env: { WAKE_API_TOKEN: apiToken, ...staleTrackingEnv(ctx.config) },
    });
    ctx.logger.info("Wake Commerce MCP server started");
  },

  async onConfigUpdate(ctx) {
    // The platform restarts the stdio MCP server with the new env; no state is held here.
    ctx.logger.info("Wake Commerce plugin config updated");
  },

  async onDisable(ctx) {
    // The platform stops the MCP server on disable; nothing else is held open.
    ctx.logger.info("Wake Commerce plugin disabled", { orgId: ctx.org.id });
  },
}));
