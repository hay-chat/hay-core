#!/usr/bin/env node
/**
 * Local Node MCP server for Freshdesk.
 *
 * Exposes the steps of a helpdesk playbook, not one tool per Freshdesk
 * endpoint: find the customer with their recent tickets, open a ticket for
 * the team, add a private note, reply, assign, change status/priority/tags,
 * and search the help center. See
 * .claude/skills/build-plugin/reference/tool-design.md.
 *
 * Env (injected by the plugin worker):
 *   FRESHDESK_SUBDOMAIN  "acme" for acme.freshdesk.com
 *   FRESHDESK_API_KEY    agent API key (HTTP Basic username)
 */

const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { StdioServerTransport } = require("@modelcontextprotocol/sdk/server/stdio.js");
const { applyToolRisk } = require("@hay/plugin-sdk/tool-risk");
const toolRisk = require("./tool-risk");

const { registerContactTools } = require("./tools/contacts");
const { registerTicketTools } = require("./tools/tickets");
const { registerArticleTools } = require("./tools/articles");

function createServer() {
  const server = applyToolRisk(new McpServer({ name: "freshdesk", version: "1.0.0" }), toolRisk);
  registerContactTools(server);
  registerTicketTools(server);
  registerArticleTools(server);
  return server;
}

async function main() {
  if (!process.env.FRESHDESK_SUBDOMAIN || !process.env.FRESHDESK_API_KEY) {
    console.error("ERROR: FRESHDESK_SUBDOMAIN and FRESHDESK_API_KEY are required");
    process.exit(1);
  }
  await createServer().connect(new StdioServerTransport());
  console.error("[freshdesk] MCP server started");
}

if (require.main === module) {
  main().catch((err) => {
    console.error("Freshdesk MCP server failed to start:", err);
    process.exit(1);
  });
}

module.exports = { createServer };
