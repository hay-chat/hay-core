/**
 * Loja Integrada plugin.
 *
 * Connects a Loja Integrada store (https://lojaintegrada.com.br) so the agent
 * can find a customer's orders by number, email or CPF/CNPJ, explain the order
 * status (situação), payment and shipping, share tracking codes (with carrier
 * events for Enviali labels), look up products and stock, and cancel or flag
 * for cancellation an order that has not shipped.
 *
 * Authentication (https://api-docs.lojaintegrada.com.br/, "Autenticação"):
 * every request carries `Authorization: chave_api <store key> aplicacao <application key>`.
 *  - The store key ("chave de API") is the merchant's: Configurações → Chave para API,
 *    available on paid plans only. It is the plugin's secret config field.
 *  - The application key ("chave de aplicação") identifies the integrator (Hay.chat).
 *    Loja Integrada issues it on request and restricts it to registered IPs. It is a
 *    host-managed field (LOJA_INTEGRADA_APP_KEY) that self-hosters may fill in.
 * Neither key expires, so there is no refresh step.
 *
 * Spawns a local Node MCP server (./mcp/index.js) that calls https://api.awsli.com.br.
 */

import { defineHayPlugin } from "@hay/plugin-sdk";

const API_BASE = "https://api.awsli.com.br";

type ConfigReader = { getOptional: <T = unknown>(key: string) => T | undefined };

function trimmed(config: ConfigReader, key: string): string | undefined {
  const value = config.getOptional<string>(key);
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** Stale-tracking thresholds → MCP env (the MCP falls back to the SDK defaults). */
function staleTrackingEnv(config: ConfigReader): Record<string, string> {
  const env: Record<string, string> = {};
  const domestic = config.getOptional<number | string>("staleTrackingDomesticDays");
  if (domestic !== undefined && domestic !== null && domestic !== "") {
    env.STALE_TRACKING_DOMESTIC_DAYS = String(domestic);
  }
  return env;
}

export default defineHayPlugin((globalCtx) => ({
  name: "Loja Integrada",

  onInitialize(ctx) {
    globalCtx.logger.info("Initializing Loja Integrada plugin");

    ctx.register.config({
      apiKey: {
        type: "string",
        label: "Store API key",
        description:
          "Your store's API key (chave de API). In the Loja Integrada panel open " +
          "Configurações → Chave para API, click Cadastrar nova chave, name it Hay.chat and " +
          "copy the key. Available on paid plans. Treated as a secret.",
        required: true,
        encrypted: true,
      },
      appKey: {
        type: "string",
        label: "Application key",
        description:
          "Hay.chat's application key (chave de aplicação), issued by Loja Integrada to the " +
          "integrator. Set by the Hay.chat server (LOJA_INTEGRADA_APP_KEY); only self-hosted " +
          "installations with their own key fill this in.",
        required: false,
        encrypted: true,
        advanced: true,
        env: "LOJA_INTEGRADA_APP_KEY",
      },
      staleTrackingDomesticDays: {
        type: "number",
        label: "Stale tracking (days)",
        description:
          "Treat a shipment as stuck when its tracking has not moved for more than this many days.",
        default: 5,
        advanced: true,
      },
    });

    ctx.register.auth.apiKey({
      id: "loja-integrada-apikey",
      label: "Loja Integrada API key",
      configField: "apiKey",
    });
  },

  async onValidateAuth(ctx) {
    const apiKey = trimmed(ctx.config, "apiKey");
    const appKey = trimmed(ctx.config, "appKey");
    if (!apiKey) {
      throw new Error("Paste your store's API key from Configurações → Chave para API.");
    }
    if (!appKey) {
      throw new Error(
        "This Hay.chat installation has no Loja Integrada application key yet. " +
          "Ask your Hay.chat administrator to set LOJA_INTEGRADA_APP_KEY.",
      );
    }

    let response: Response;
    try {
      // Order search exercises exactly what the plugin reads and returns 200 for an empty store.
      response = await fetch(`${API_BASE}/v1/pedido/search?limit=1`, {
        headers: {
          Authorization: `chave_api ${apiKey} aplicacao ${appKey}`,
          Accept: "application/json",
        },
        signal: AbortSignal.timeout(15000),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      ctx.logger.error("Loja Integrada unreachable during validation", { error: message });
      throw new Error("Could not reach Loja Integrada. Try again in a moment.");
    }

    if (response.ok) return true;
    ctx.logger.error("Loja Integrada rejected the credentials", { status: response.status });
    if (response.status === 401 || response.status === 403) {
      throw new Error(
        "Loja Integrada refused the API key. Check that you copied the whole key from " +
          "Configurações → Chave para API and that it was not deleted. If the key is right, " +
          "the Hay.chat application key may not be enabled for this server yet.",
      );
    }
    if (response.status === 429) {
      throw new Error("Loja Integrada is limiting requests right now. Try again in a minute.");
    }
    throw new Error(`Loja Integrada answered with HTTP ${response.status}. Try again later.`);
  },

  async onStart(ctx) {
    if (!ctx.auth.get()) {
      ctx.logger.info("Loja Integrada not connected yet: MCP tools are not available.");
      return;
    }
    const apiKey = trimmed(ctx.config, "apiKey");
    const appKey = trimmed(ctx.config, "appKey");
    if (!apiKey || !appKey) {
      ctx.logger.warn("Loja Integrada store key or application key missing: MCP server not started.");
      return;
    }

    await ctx.mcp.startLocalStdio({
      id: "loja-integrada-mcp",
      command: "node",
      args: ["index.js"],
      cwd: "./mcp",
      env: {
        LOJA_INTEGRADA_API_KEY: apiKey,
        LOJA_INTEGRADA_APP_KEY: appKey,
        ...staleTrackingEnv(ctx.config),
      },
    });
    ctx.logger.info("Loja Integrada MCP server started");
  },

  async onConfigUpdate(ctx) {
    // The platform restarts the stdio MCP server with the new env; no state is held here.
    ctx.logger.info("Loja Integrada plugin config updated");
  },

  async onDisable(ctx) {
    // The platform stops the MCP server on disable; nothing else is held open.
    ctx.logger.info("Loja Integrada plugin disabled", { orgId: ctx.org.id });
  },
}));
