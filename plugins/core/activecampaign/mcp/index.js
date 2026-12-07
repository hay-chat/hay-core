#!/usr/bin/env node
/**
 * Local Node MCP server for ActiveCampaign (API v3).
 *
 * Exposes the steps of a support playbook, not one tool per endpoint: each
 * tool finds the customer's contact by the email core verified, resolves
 * lists, tags, fields, pipelines and stages from their names, runs the
 * requests it needs in order and answers with a relayable summary. See
 * .claude/skills/build-plugin/reference/tool-design.md.
 *
 * Env (injected by the plugin worker):
 *   ACTIVECAMPAIGN_API_URL          account API origin, e.g. https://acme.api-us1.com
 *   ACTIVECAMPAIGN_API_KEY          API key (Settings → Developer)
 *   ACTIVECAMPAIGN_EVENT_ACCOUNT_ID event tracking account id (actid), optional
 *   ACTIVECAMPAIGN_EVENT_KEY        event tracking key, optional; with the id it adds
 *                                   activecampaign_track_event
 */

const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { StdioServerTransport } = require("@modelcontextprotocol/sdk/server/stdio.js");
const { applyToolRisk } = require("@hay/plugin-sdk/tool-risk");
const toolRisk = require("./tool-risk");

const { registerContactTools } = require("./tools/contacts");
const { registerMarketingTools } = require("./tools/marketing");
const { registerDealTools } = require("./tools/deals");

/** Event tracking is optional: the tool exists only when both tracking credentials are set. */
function eventTrackingConfigured(env = process.env) {
  return Boolean(
    (env.ACTIVECAMPAIGN_EVENT_ACCOUNT_ID || "").trim() &&
    (env.ACTIVECAMPAIGN_EVENT_KEY || "").trim(),
  );
}

function createServer({ eventTracking = eventTrackingConfigured() } = {}) {
  const server = applyToolRisk(
    new McpServer({ name: "activecampaign", version: "1.0.0" }),
    toolRisk,
  );
  registerContactTools(server);
  registerMarketingTools(server, { eventTracking });
  registerDealTools(server);
  return server;
}

async function main() {
  if (!process.env.ACTIVECAMPAIGN_API_URL || !process.env.ACTIVECAMPAIGN_API_KEY) {
    console.error("ERROR: ACTIVECAMPAIGN_API_URL and ACTIVECAMPAIGN_API_KEY are required");
    process.exit(1);
  }
  await createServer().connect(new StdioServerTransport());
  console.error("[activecampaign] MCP server started");
}

if (require.main === module) {
  main().catch((err) => {
    console.error("ActiveCampaign MCP server failed to start:", err);
    process.exit(1);
  });
}

module.exports = { createServer, eventTrackingConfigured };
