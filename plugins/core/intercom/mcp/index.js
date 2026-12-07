#!/usr/bin/env node
/**
 * Local Node MCP server for Intercom (helpdesk connector).
 *
 * One tool per support step, not one per Intercom endpoint: find the customer,
 * read a conversation, hand off to the team, note, reply, assign, tag,
 * close/snooze/reopen, search Help Center articles, list teams.
 *
 * Env (injected by the plugin worker):
 *   INTERCOM_ACCESS_TOKEN   OAuth access token or a private app's access token
 *   INTERCOM_REGION         us (default) | eu | au
 *   INTERCOM_HANDOFF_TEAM   optional team name hand-offs are assigned to
 */

const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { StdioServerTransport } = require("@modelcontextprotocol/sdk/server/stdio.js");
const { applyToolRisk } = require("@hay/plugin-sdk/tool-risk");
const toolRisk = require("./tool-risk");

const { registerCustomerTools } = require("./tools/customers");
const { registerConversationTools } = require("./tools/conversations");
const { registerArticleTools } = require("./tools/articles");

function createServer() {
  const server = applyToolRisk(new McpServer({ name: "intercom", version: "1.0.0" }), toolRisk);
  registerCustomerTools(server);
  registerConversationTools(server);
  registerArticleTools(server);
  return server;
}

async function main() {
  if (!process.env.INTERCOM_ACCESS_TOKEN) {
    console.error("ERROR: INTERCOM_ACCESS_TOKEN environment variable is required");
    process.exit(1);
  }
  await createServer().connect(new StdioServerTransport());
  console.error("[intercom] MCP server started");
}

if (require.main === module) {
  main().catch((err) => {
    console.error("Intercom MCP server failed to start:", err);
    process.exit(1);
  });
}

module.exports = { createServer };
