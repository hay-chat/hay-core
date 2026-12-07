/**
 * Drip Plugin
 *
 * Connects a Drip account (e-commerce email marketing) so the agent can look a
 * customer up as a subscriber, capture a lead from the chat, keep the
 * subscriber's details and tags current, record custom events that drive Drip
 * workflows, start an email series campaign or workflow, and unsubscribe a
 * customer from all mailings when they ask.
 *
 * Spawns a local Node MCP server (./mcp/index.js) that calls the Drip REST API
 * v2 with the merchant's API token. How it authenticates: ./connection.ts.
 */

import { defineHayPlugin } from "@hay/plugin-sdk";
import { DEFAULT_LEAD_EVENT, accountId, apiToken, checkAccount } from "./connection.js";

export default defineHayPlugin((globalCtx) => ({
  name: "Drip",

  onInitialize(ctx) {
    ctx.register.config({
      apiToken: {
        type: "string",
        label: "API token",
        description:
          "In Drip open User Settings and copy your API Token. Changes are made as this user. Stored encrypted.",
        required: true,
        encrypted: true,
      },
      accountId: {
        type: "string",
        label: "Account ID",
        description: "The number after getdrip.com/ in your Drip dashboard address, e.g. 9999999.",
        required: true,
      },
      leadEvent: {
        type: "string",
        label: "Lead event name",
        description:
          "Name of the custom event Drip records when the agent captures a lead from the chat. " +
          "Use it to start a workflow or build a segment.",
        required: false,
        default: DEFAULT_LEAD_EVENT,
      },
      allowedSequences: {
        type: "string",
        label: "Campaigns and workflows the agent may start",
        description:
          "Comma-separated names of the email series campaigns and workflows the agent may put a " +
          "customer on. Empty: none. Only active ones are used.",
        required: false,
      },
    });

    ctx.register.auth.apiKey({
      id: "drip-apikey",
      label: "Drip API token",
      configField: "apiToken",
    });

    ctx.register.setup({
      steps: [
        { id: "account", kind: "fields", fields: ["apiToken", "accountId"] },
        {
          id: "automation",
          kind: "fields",
          fields: ["leadEvent", "allowedSequences"],
          optional: true,
        },
        { id: "verify", kind: "verify" },
      ],
    });

    globalCtx.logger.info("Drip plugin config, auth and setup registered");
  },

  async onValidateAuth(ctx) {
    await checkAccount(apiToken(ctx.config), accountId(ctx.config));
    return true;
  },

  async onStart(ctx) {
    const token = apiToken(ctx.config);
    const account = accountId(ctx.config);
    if (!ctx.auth.get() || !token || !account) {
      ctx.logger.info("Drip: API token or account ID not set. MCP not started.");
      return;
    }

    await ctx.mcp.startLocalStdio({
      id: "drip-mcp",
      command: "node",
      args: ["index.js"],
      cwd: "./mcp",
      env: {
        DRIP_API_TOKEN: token,
        DRIP_ACCOUNT_ID: account,
        DRIP_LEAD_EVENT: ctx.config.getOptional<string>("leadEvent")?.trim() || DEFAULT_LEAD_EVENT,
        DRIP_ALLOWED_SEQUENCES: ctx.config.getOptional<string>("allowedSequences")?.trim() ?? "",
      },
    });
    ctx.logger.info("Drip MCP server started", { orgId: ctx.org.id });
  },

  // The platform restarts the MCP server on config changes; no state is held here.
  async onConfigUpdate(ctx) {
    ctx.logger.info("Drip plugin config updated");
  },

  // The platform stops the MCP server; nothing else was opened.
  async onDisable(ctx) {
    ctx.logger.info("Drip plugin disabled", { orgId: ctx.org.id });
  },
}));
