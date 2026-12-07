#!/usr/bin/env node
/**
 * Local Node MCP server for Zoho Desk (REST API v1).
 *
 * Seven tools, one per support step, not one per Zoho Desk endpoint: find the
 * customer's tickets, open a ticket with its thread, hand off with a new
 * ticket, reply to the customer, leave a private comment, change status or
 * priority, and answer from the knowledge base. See
 * .claude/skills/build-plugin/reference/tool-design.md.
 *
 * Env (injected by the plugin worker, see src/mcp-process.ts):
 *   ZOHO_DESK_URL                  the account's Zoho Desk host, e.g. https://desk.zoho.eu
 *   ZOHO_DESK_ACCESS_TOKEN         OAuth access token
 *   ZOHO_DESK_ORG_ID               optional orgId header
 *   ZOHO_DESK_DEFAULT_DEPARTMENT   optional department name for new tickets
 */

const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { StdioServerTransport } = require("@modelcontextprotocol/sdk/server/stdio.js");
const { applyToolRisk } = require("@hay/plugin-sdk/tool-risk");
const toolRisk = require("./tool-risk");

const { registerTicketTools } = require("./tools/tickets");
const { registerArticleTools } = require("./tools/articles");

function createServer() {
  const server = applyToolRisk(new McpServer({ name: "zoho-desk", version: "1.0.0" }), toolRisk);
  registerTicketTools(server);
  registerArticleTools(server);
  return server;
}

async function main() {
  if (!process.env.ZOHO_DESK_URL || !process.env.ZOHO_DESK_ACCESS_TOKEN) {
    console.error("ERROR: ZOHO_DESK_URL and ZOHO_DESK_ACCESS_TOKEN are required");
    process.exit(1);
  }
  await createServer().connect(new StdioServerTransport());
  console.error("[zoho-desk] MCP server started");
}

if (require.main === module) {
  main().catch((err) => {
    console.error("Zoho Desk MCP server failed to start:", err);
    process.exit(1);
  });
}

module.exports = { createServer };
