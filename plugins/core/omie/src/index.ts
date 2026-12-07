/**
 * Omie Plugin: Brazilian ERP for small and medium companies.
 *
 * Connects an Omie company with its App Key and App Secret, so the agent can
 * find a customer by CPF/CNPJ or email, list their sales orders with status,
 * share the NF-e with its DANFE and XML links, list their receivables with the
 * boleto link, and check products and stock. All tools only read. Runs the
 * bundled MCP server in ./mcp.
 *
 * Why not OAuth: Omie's API authenticates every call with the app's key pair
 * (one pair per company app); there is no OAuth flow for integrations.
 *
 * @see https://ajuda.omie.com.br/pt-BR/articles/499061-obtendo-a-chave-de-acesso-para-integracoes-de-api
 * @see https://developer.omie.com.br/service-list/
 */

import { defineHayPlugin } from "@hay/plugin-sdk";
import { checkConnection } from "./connection.js";

interface ConfigReader {
  getOptional: <T = unknown>(key: string) => T | undefined;
}

interface OmieKeys {
  appKey: string;
  appSecret: string;
}

function readKeys(config: ConfigReader): OmieKeys | null {
  const appKey = String(config.getOptional<string | number>("appKey") ?? "").trim();
  const appSecret = config.getOptional<string>("appSecret")?.trim();
  if (!appKey || !appSecret) return null;
  return { appKey, appSecret };
}

export default defineHayPlugin((globalCtx) => ({
  name: "Omie",

  onInitialize(ctx) {
    ctx.register.config({
      appKey: {
        type: "string",
        label: "App Key",
        description:
          "In Omie, open Meus Aplicativos, click the gear on your company's app, choose Resumo " +
          "do App and copy the App Key from Chave de Integração (API). Only administrators see it.",
        placeholder: "1234567890123",
        required: true,
      },
      appSecret: {
        type: "string",
        label: "App Secret",
        description:
          "From the same place: click Exibir next to the App Secret and copy it. Stored encrypted.",
        required: true,
        encrypted: true,
      },
    });

    ctx.register.auth.apiKey({
      id: "omie-app-keys",
      label: "Omie App Key and App Secret",
      configField: "appSecret",
    });

    globalCtx.logger.info("Omie plugin config and auth registered");
  },

  /** Connection test: list one company with the keys. */
  async onValidateAuth(ctx) {
    const keys = readKeys(ctx.config);
    if (!keys) throw new Error("Fill in both the App Key and the App Secret.");
    try {
      await checkConnection(keys.appKey, keys.appSecret);
      ctx.logger.info("Omie keys validated");
      return true;
    } catch (error) {
      ctx.logger.warn("Omie connection check failed");
      throw error;
    }
  },

  async onStart(ctx) {
    const keys = readKeys(ctx.config);
    if (!ctx.auth.get() || !keys) {
      ctx.logger.info(
        "Omie: App Key / App Secret not configured. Plugin enabled but MCP tools are not " +
          "available until they are added in the plugin settings.",
      );
      return;
    }

    await ctx.mcp.startLocalStdio({
      id: "omie-mcp",
      command: "node",
      args: ["index.js"],
      cwd: "./mcp",
      env: { OMIE_APP_KEY: keys.appKey, OMIE_APP_SECRET: keys.appSecret },
    });
    ctx.logger.info("Omie MCP server started", { orgId: ctx.org.id });
  },

  // The platform restarts the stdio MCP server with the new keys after this hook.
  async onConfigUpdate(ctx) {
    ctx.logger.info("Omie plugin config updated");
  },

  // The platform stops the MCP server on disable; nothing else is held open.
  async onDisable(ctx) {
    ctx.logger.info("Omie plugin disabled", { orgId: ctx.org.id });
  },
}));
