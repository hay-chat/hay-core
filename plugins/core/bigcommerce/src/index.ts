/**
 * BigCommerce Plugin.
 *
 * Connects a BigCommerce store with a store-level API account: the store hash
 * (the id in https://api.bigcommerce.com/stores/{store_hash}/…) and the
 * account's access token, sent as the `X-Auth-Token` header. Store-level
 * accounts are created by the merchant in Settings → Store-level API accounts
 * and need no app review; their tokens do not expire and their scopes are
 * fixed at creation.
 *
 * The agent can then find a customer's orders, read an order (status, items,
 * shipments and tracking, totals), search products with price and stock,
 * change the delivery address of an unshipped order (verified owner only),
 * and cancel or refund an order (held for approval).
 *
 * Spawns the local Node MCP server in ./mcp, which calls the BigCommerce REST API.
 *
 * @see https://docs.bigcommerce.com/docs/start/authentication/api-accounts
 */

import { defineHayPlugin } from "@hay/plugin-sdk";
import {
  BigCommerceSetupError,
  normalizeStoreHash,
  readCredentials,
  validate,
} from "./connection.js";

export default defineHayPlugin((globalCtx) => ({
  name: "BigCommerce",

  onInitialize(ctx) {
    globalCtx.logger.info("Initializing BigCommerce plugin");

    ctx.register.config({
      storeHash: {
        type: "string",
        label: "Store hash",
        description:
          "The id in your store's API path, https://api.bigcommerce.com/stores/<store hash>/v3/, " +
          "shown when you create the API account (e.g. abc123xyz0). Pasting the whole API path works too.",
        placeholder: "abc123xyz0",
        required: true,
      },
      accessToken: {
        type: "string",
        label: "Access token",
        description:
          "In the BigCommerce control panel, open Settings → Store-level API accounts, create an " +
          "account with the scopes listed in the guide and copy its access token. Treated as a secret.",
        required: true,
        encrypted: true,
      },
    });

    ctx.register.auth.apiKey({
      id: "bigcommerce-access-token",
      label: "BigCommerce store-level API account",
      configField: "accessToken",
    });
  },

  async onValidateAuth(ctx) {
    const rawHash = ctx.config.getOptional<string>("storeHash");
    if (rawHash && !normalizeStoreHash(rawHash)) {
      throw new Error(
        "That is not a BigCommerce store hash. It is the short code of letters and digits in " +
          "https://api.bigcommerce.com/stores/<store hash>/v3/.",
      );
    }
    const creds = readCredentials(ctx.config);
    if (!creds) throw new Error("Store hash and access token are required.");
    try {
      const storeName = await validate(creds);
      ctx.logger.info("BigCommerce credentials validated", {
        storeHash: creds.storeHash,
        storeName,
      });
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      ctx.logger.error("Failed to validate BigCommerce credentials", { error: message });
      if (error instanceof BigCommerceSetupError) throw error;
      throw new Error(`Could not reach BigCommerce: ${message}`);
    }
  },

  async onStart(ctx) {
    ctx.logger.info("Starting BigCommerce plugin for org", { orgId: ctx.org.id });
    const creds = readCredentials(ctx.config);
    if (!ctx.auth.get() || !creds) {
      ctx.logger.info(
        "BigCommerce credentials not configured: plugin enabled but MCP tools are not available. " +
          "Add the store hash and access token in the plugin settings.",
      );
      return;
    }

    await ctx.mcp.startLocalStdio({
      id: "bigcommerce-mcp",
      command: "node",
      args: ["index.js"],
      cwd: "./mcp",
      env: {
        BIGCOMMERCE_STORE_HASH: creds.storeHash,
        BIGCOMMERCE_ACCESS_TOKEN: creds.accessToken,
      },
    });
    ctx.logger.info("BigCommerce MCP server started");
  },

  async onConfigUpdate(ctx) {
    // The platform restarts the stdio MCP server with the new env after this hook.
    ctx.logger.info("BigCommerce plugin config updated");
  },

  async onDisable(ctx) {
    // The platform stops the MCP server on disable; nothing else is held open.
    ctx.logger.info("BigCommerce plugin disabled for org", { orgId: ctx.org.id });
  },
}));
