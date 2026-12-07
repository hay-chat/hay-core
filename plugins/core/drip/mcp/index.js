#!/usr/bin/env node
/**
 * Local Node MCP server for Drip (REST API v2, https://developer.drip.com/).
 *
 * One tool per support step, not one per endpoint.
 *
 * Env (injected by the plugin worker):
 *   DRIP_API_TOKEN          the merchant's API token (Basic auth username)
 *   DRIP_ACCOUNT_ID         the numeric Drip account ID
 *   DRIP_LEAD_EVENT         event name recorded for leads captured in the chat
 *   DRIP_ALLOWED_SEQUENCES  comma-separated campaign/workflow names the agent may start
 */

const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { StdioServerTransport } = require("@modelcontextprotocol/sdk/server/stdio.js");
const { applyToolRisk } = require("@hay/plugin-sdk/tool-risk");
const toolRisk = require("./tool-risk");

const { registerSubscriberTools } = require("./tools/subscribers");
const { registerEngagementTools } = require("./tools/engagement");

function createServer() {
  const server = applyToolRisk(new McpServer({ name: "drip", version: "1.0.0" }), toolRisk);
  registerSubscriberTools(server);
  registerEngagementTools(server);
  return server;
}

async function main() {
  if (!(process.env.DRIP_API_TOKEN || "").trim() || !(process.env.DRIP_ACCOUNT_ID || "").trim()) {
    console.error("ERROR: set DRIP_API_TOKEN and DRIP_ACCOUNT_ID");
    process.exit(1);
  }
  await createServer().connect(new StdioServerTransport());
  console.error("[drip] MCP server started");
}

if (require.main === module) {
  main().catch((err) => {
    console.error("Drip MCP server failed to start:", err);
    process.exit(1);
  });
}

module.exports = { createServer };
