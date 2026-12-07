/**
 * Mews plugin.
 *
 * Connects a hotel's Mews property (https://www.mews.com) so the agent can find a guest's
 * reservation (confirmation number + matching last name or email), explain its dates, state
 * and balance, check availability and prices, answer property questions (check-in times,
 * contact), pass requests to the hotel team as Mews tasks and file booking requests that the
 * hotel confirms.
 *
 * Authentication (https://docs.mews.com/connector-api/guidelines/authentication): every
 * Connector API request is a POST whose JSON body carries three fields.
 *  - ClientToken: identifies the integration (Hay.chat). Mews issues it after certification;
 *    the same token serves every property. Host-managed field (MEWS_CLIENT_TOKEN).
 *  - AccessToken: identifies the property. The hotel's Mews admin generates it when connecting
 *    the integration in the Mews Marketplace and pastes it here. The plugin's secret field.
 *  - Client: the integration's name and version (CLIENT_NAME below).
 * Tokens do not expire on a schedule; the hotel can revoke the AccessToken in Mews.
 *
 * Because the tokens travel in the request body, no request body is ever logged.
 *
 * Spawns a local Node MCP server (./mcp/index.js) that calls the Connector API.
 */

import { defineHayPlugin } from "@hay/plugin-sdk";

const CLIENT_NAME = "Hay.chat 1.0.0";
const PLATFORM = {
  production: "https://api.mews.com",
  demo: "https://api.mews-demo.com",
} as const;

type ConfigReader = { getOptional: <T = unknown>(key: string) => T | undefined };

function trimmed(config: ConfigReader, key: string): string | undefined {
  const value = config.getOptional<string>(key);
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function platformAddress(config: ConfigReader): string {
  return trimmed(config, "environment") === "demo" ? PLATFORM.demo : PLATFORM.production;
}

export default defineHayPlugin((globalCtx) => ({
  name: "Mews",

  onInitialize(ctx) {
    globalCtx.logger.info("Initializing Mews plugin");

    ctx.register.config({
      accessToken: {
        type: "string",
        label: "Access token",
        description:
          "Your property's Mews access token for Hay.chat. In Mews Operations open the " +
          "Marketplace, connect the Hay.chat integration and copy the access token it shows " +
          "(or ask Mews support for it). Treated as a secret.",
        required: true,
        encrypted: true,
      },
      clientToken: {
        type: "string",
        label: "Client token",
        description:
          "Hay.chat's Mews client token, issued by Mews to the integration after certification. " +
          "Set by the Hay.chat server (MEWS_CLIENT_TOKEN); only self-hosted installations with " +
          "their own certified integration fill this in.",
        required: false,
        encrypted: true,
        advanced: true,
        env: "MEWS_CLIENT_TOKEN",
      },
      environment: {
        type: "string",
        label: "Mews environment",
        description:
          "Production for a live hotel. Demo connects to Mews's public test hotel (api.mews-demo.com) " +
          "for trying the plugin out; never put real guest data there.",
        options: [
          { label: "Production", value: "production" },
          { label: "Demo (test hotel)", value: "demo" },
        ],
        default: "production",
        advanced: true,
      },
      stayService: {
        type: "string",
        label: "Stay service",
        description:
          "Name of the Mews service guests book rooms in (e.g. Accommodation). Leave empty to use " +
          "the property's first nightly bookable service.",
        required: false,
        advanced: true,
      },
    });

    ctx.register.auth.apiKey({
      id: "mews-access-token",
      label: "Mews access token",
      configField: "accessToken",
    });
  },

  async onValidateAuth(ctx) {
    const accessToken = trimmed(ctx.config, "accessToken");
    const clientToken = trimmed(ctx.config, "clientToken");
    if (!accessToken) {
      throw new Error("Paste the access token Mews shows when you connect Hay.chat in the Mews Marketplace.");
    }
    if (!clientToken) {
      throw new Error(
        "This Hay.chat installation has no Mews client token yet. " +
          "Ask your Hay.chat administrator to set MEWS_CLIENT_TOKEN.",
      );
    }

    let response: Response;
    try {
      // The cheapest call that proves both tokens: the property's own configuration.
      response = await fetch(`${platformAddress(ctx.config)}/api/connector/v1/configuration/get`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ ClientToken: clientToken, AccessToken: accessToken, Client: CLIENT_NAME }),
        signal: AbortSignal.timeout(15000),
      });
    } catch {
      ctx.logger.error("Mews unreachable during validation");
      throw new Error("Could not reach Mews. Try again in a moment.");
    }

    if (response.ok) {
      const data = (await response.json().catch(() => null)) as { Enterprise?: { IsPortfolio?: boolean } } | null;
      if (data?.Enterprise?.IsPortfolio) {
        throw new Error(
          "This is a portfolio (multi-property) token. Connect each hotel with its own property access token.",
        );
      }
      return true;
    }
    // Log the status only: the request body holds the tokens and is never logged.
    ctx.logger.error("Mews rejected the credentials", { status: response.status });
    if (response.status === 401) {
      throw new Error(
        "Mews refused the access token. Check that you copied the whole token for this property, " +
          "that it was not revoked, and that the Hay.chat integration is enabled in your Mews Marketplace.",
      );
    }
    if (response.status === 429) {
      throw new Error("Mews is limiting requests right now. Try again in a minute.");
    }
    throw new Error(`Mews answered with HTTP ${response.status}. Try again later.`);
  },

  async onStart(ctx) {
    if (!ctx.auth.get()) {
      ctx.logger.info("Mews not connected yet: MCP tools are not available.");
      return;
    }
    const accessToken = trimmed(ctx.config, "accessToken");
    const clientToken = trimmed(ctx.config, "clientToken");
    if (!accessToken || !clientToken) {
      ctx.logger.warn("Mews access token or client token missing: MCP server not started.");
      return;
    }
    const stayService = trimmed(ctx.config, "stayService");

    await ctx.mcp.startLocalStdio({
      id: "mews-mcp",
      command: "node",
      args: ["index.js"],
      cwd: "./mcp",
      env: {
        MEWS_CLIENT_TOKEN: clientToken,
        MEWS_ACCESS_TOKEN: accessToken,
        MEWS_CLIENT_NAME: CLIENT_NAME,
        MEWS_API_BASE: platformAddress(ctx.config),
        ...(stayService ? { MEWS_SERVICE_NAME: stayService } : {}),
      },
    });
    ctx.logger.info("Mews MCP server started");
  },

  async onConfigUpdate(ctx) {
    // The platform restarts the stdio MCP server with the new env; no state is held here.
    ctx.logger.info("Mews plugin config updated");
  },

  async onDisable(ctx) {
    // The platform stops the MCP server on disable; nothing else is held open.
    ctx.logger.info("Mews plugin disabled", { orgId: ctx.org.id });
  },
}));
