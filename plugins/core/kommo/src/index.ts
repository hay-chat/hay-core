/**
 * Kommo Plugin (formerly amoCRM)
 *
 * Connects a Kommo CRM account so the support agent can recognise who it is
 * talking to (contact and their leads), hand a sales conversation to the team
 * as a lead, move a lead to another pipeline stage, log a note and create a
 * task for the team. Spawns a local Node MCP server (./mcp/index.js) over the
 * Kommo REST API v4 on the account's own subdomain.
 *
 * Auth: a long-lived token from a private integration the merchant creates in
 * their own Kommo account (Settings → Integrations → Create integration).
 * Private integrations need no Kommo moderation. A Hay-owned public
 * integration (OAuth 2.0 "button on site") would need a Kommo technical
 * workspace and Kommo's moderation; see README.md.
 *
 * @see https://developers.kommo.com/docs/long-lived-token
 * @see https://developers.kommo.com/docs/private-integration
 */

import { defineHayPlugin } from "@hay/plugin-sdk";
import { readConnection } from "./connection.js";

const VALIDATE_TIMEOUT_MS = 15000;

export default defineHayPlugin((globalCtx) => ({
  name: "Kommo",

  onInitialize(ctx) {
    ctx.register.config({
      subdomain: {
        type: "string",
        label: "Kommo subdomain",
        description:
          "The part before .kommo.com in your Kommo address, e.g. acme for acme.kommo.com.",
        required: true,
      },
      accessToken: {
        type: "string",
        label: "Long-lived token",
        description:
          "In Kommo, as an administrator: Settings → Integrations → Create integration " +
          "(private), then on its Keys and scopes tab click Generate long-lived token. " +
          "The agent acts with that administrator's rights.",
        required: true,
        encrypted: true,
      },
    });

    ctx.register.auth.apiKey({
      id: "kommo-token",
      label: "Kommo long-lived token",
      configField: "accessToken",
    });

    globalCtx.logger.info("Kommo plugin config and auth registered");
  },

  /** Connection test: GET /api/v4/account on the account's own subdomain. */
  async onValidateAuth(ctx) {
    const connection = readConnection(ctx.config);
    if ("missing" in connection) throw new Error(connection.missing);

    let response: Response;
    try {
      response = await fetch(`${connection.baseUrl}/api/v4/account`, {
        headers: { Authorization: `Bearer ${connection.token}`, Accept: "application/json" },
        signal: AbortSignal.timeout(VALIDATE_TIMEOUT_MS),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Could not reach Kommo at ${connection.baseUrl}: ${message}`);
    }

    if (response.ok) return true;
    ctx.logger.warn("Kommo validation failed", { status: response.status });
    if (response.status === 401) {
      throw new Error(
        "Kommo rejected the token. It may have expired or been revoked: generate a new " +
          "long-lived token on your integration's Keys and scopes tab.",
      );
    }
    if (response.status === 402) {
      throw new Error("Kommo says this account's subscription is not paid.");
    }
    if (response.status === 403) {
      throw new Error(
        "Kommo refused access. Check the token belongs to this account, and that the " +
          "integration has access to account data.",
      );
    }
    if (response.status === 404) {
      throw new Error(`No Kommo account answers at ${connection.baseUrl}. Check the subdomain.`);
    }
    throw new Error(`Kommo answered with status ${response.status}. Try again later.`);
  },

  async onStart(ctx) {
    const connection = readConnection(ctx.config);
    if ("missing" in connection) {
      ctx.logger.info(`Kommo: ${connection.missing} MCP not started.`);
      return;
    }

    await ctx.mcp.startLocalStdio({
      id: "kommo-mcp",
      command: "node",
      args: ["index.js"],
      cwd: "./mcp",
      env: { KOMMO_API_BASE: connection.baseUrl, KOMMO_ACCESS_TOKEN: connection.token },
    });
    ctx.logger.info("Kommo MCP server started", { orgId: ctx.org.id });
  },

  // The platform restarts the MCP server on config changes; no state is held here.
  async onConfigUpdate(ctx) {
    ctx.logger.info("Kommo plugin config updated");
  },

  // The platform stops the MCP server; nothing else was opened.
  async onDisable(ctx) {
    ctx.logger.info("Kommo plugin disabled", { orgId: ctx.org.id });
  },
}));
