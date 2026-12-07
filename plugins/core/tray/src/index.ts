/**
 * Tray Commerce plugin — Brazilian e-commerce platform (developers.tray.com.br).
 *
 * Connection: Hay.chat is registered as a Tray partner app (consumer key and
 * secret, set on the server as TRAY_CLIENT_ID / TRAY_CLIENT_SECRET). The
 * merchant installs the app from their store admin (Meus aplicativos), copies
 * the authorization code the app page shows and pastes it here with their
 * store address. The worker exchanges the code for an access token (about 3
 * hours) and a refresh token (about 30 days) against the store's own API host
 * and keeps them in `ctx.state` (see ./tray-auth.ts).
 *
 * Tray's authorize/token endpoints live on each store's own domain and use
 * non-standard parameter names (consumer_key, callback, refresh via GET), so
 * core's generic OAuth2 flow cannot run them; the code is pasted instead.
 *
 * The MCP server (./mcp) gets the store's API address and the current tokens;
 * it refreshes the access token in memory while it runs.
 */

import { defineHayPlugin } from "@hay/plugin-sdk";
import {
  ensureTokens,
  fetchStoreInfo,
  normalizeApiAddress,
  TrayAuthError,
  type TrayTokens,
} from "./tray-auth.js";

interface ConfigReader {
  getOptional: <T = unknown>(key: string) => T | undefined;
}

interface ConnectionSettings {
  apiAddress: string;
  code: string;
  consumerKey: string;
  consumerSecret: string;
}

type Settings = { ok: true; settings: ConnectionSettings } | { ok: false; missing: string };

function readSettings(config: ConfigReader): Settings {
  const rawAddress = config.getOptional<string>("storeUrl");
  const code = config.getOptional<string>("authCode")?.trim();
  const consumerKey = config.getOptional<string>("consumerKey")?.trim();
  const consumerSecret = config.getOptional<string>("consumerSecret")?.trim();
  if (!rawAddress || !code) {
    return { ok: false, missing: "Store address and Authorization code are required." };
  }
  const apiAddress = normalizeApiAddress(rawAddress);
  if (!apiAddress) {
    return {
      ok: false,
      missing:
        "The store address is not valid. Use your store's https address, e.g. " +
        "https://www.minhaloja.com.br.",
    };
  }
  if (!consumerKey || !consumerSecret) {
    return {
      ok: false,
      missing:
        "Tray is not set up on this Hay.chat server (the app's consumer key and secret are " +
        "missing). Contact Hay.chat support.",
    };
  }
  return { ok: true, settings: { apiAddress, code, consumerKey, consumerSecret } };
}

export default defineHayPlugin((globalCtx) => {
  async function tokensFor(
    settings: ConnectionSettings,
    logger: { info: (msg: string, ctx?: Record<string, unknown>) => void },
  ): Promise<TrayTokens> {
    if (!globalCtx.state) {
      logger.info("Tray: no plugin state available; tokens are not kept across restarts");
    }
    return ensureTokens({ state: globalCtx.state, ...settings, logger });
  }

  return {
    name: "Tray",

    onInitialize(ctx) {
      ctx.register.config({
        storeUrl: {
          type: "string",
          label: "Store address",
          description:
            "Your store's address, e.g. https://www.minhaloja.com.br (or its API address " +
            "ending in /web_api).",
          placeholder: "https://www.minhaloja.com.br",
          required: true,
        },
        authCode: {
          type: "string",
          label: "Authorization code",
          description:
            "In your Tray admin open Meus aplicativos, find Hay.chat, click Acessar and copy the " +
            "code shown there.",
          required: true,
          encrypted: true,
        },
        consumerKey: {
          type: "string",
          label: "Consumer key",
          description: "Hay.chat's Tray app key. Set by the Hay.chat server; leave empty.",
          required: false,
          env: "TRAY_CLIENT_ID",
          advanced: true,
        },
        consumerSecret: {
          type: "string",
          label: "Consumer secret",
          description: "Hay.chat's Tray app secret. Set by the Hay.chat server; leave empty.",
          required: false,
          encrypted: true,
          env: "TRAY_CLIENT_SECRET",
          advanced: true,
        },
      });

      ctx.register.auth.apiKey({
        id: "tray-code",
        label: "Tray authorization code",
        configField: "authCode",
      });
    },

    async onValidateAuth(ctx) {
      const read = readSettings(ctx.config);
      if (!read.ok) throw new Error(read.missing);
      try {
        const tokens = await tokensFor(read.settings, ctx.logger);
        const store = await fetchStoreInfo(tokens);
        ctx.logger.info("Tray connection verified", { storeId: store.id ?? tokens.storeId });
        return true;
      } catch (error) {
        if (error instanceof TrayAuthError) throw new Error(error.message);
        const message = error instanceof Error ? error.message : String(error);
        ctx.logger.error("Tray validation failed", { error: message });
        throw new Error(
          `Could not reach the Tray store at ${read.settings.apiAddress}. Check the address.`,
        );
      }
    },

    async onStart(ctx) {
      const read = readSettings(ctx.config);
      if (!read.ok) {
        ctx.logger.info(`Tray: not connected yet (${read.missing}) MCP not started.`);
        return;
      }

      let tokens: TrayTokens;
      try {
        tokens = await tokensFor(read.settings, ctx.logger);
      } catch (error) {
        // Stay installed but degraded; the merchant reconnects with a new code.
        ctx.logger.error("Tray: could not get an access key — MCP not started", {
          error: error instanceof Error ? error.message : String(error),
        });
        return;
      }

      try {
        await ctx.mcp.startLocalStdio({
          id: "tray-mcp",
          command: "node",
          args: ["index.js"],
          cwd: "./mcp",
          env: {
            TRAY_API_ADDRESS: tokens.apiAddress,
            TRAY_ACCESS_TOKEN: tokens.accessToken,
            TRAY_ACCESS_EXPIRES_AT: tokens.accessExpiresAt ?? "",
            TRAY_REFRESH_TOKEN: tokens.refreshToken ?? "",
          },
        });
        ctx.logger.info("Tray MCP server started", { storeId: tokens.storeId });
      } catch (error) {
        ctx.logger.error("Failed to start Tray MCP server", error);
        throw error;
      }
    },

    async onConfigUpdate(ctx) {
      // The platform restarts the stdio MCP server after this hook; onStart
      // exchanges the code again when the store address or code changed.
      ctx.logger.info("Tray plugin config updated");
    },

    async onDisable(ctx) {
      ctx.logger.info("Tray plugin disabled for org", { orgId: ctx.org.id });
    },
  };
});
