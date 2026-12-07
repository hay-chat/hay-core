#!/usr/bin/env node
/**
 * Local Node MCP server for Gorgias.
 *
 * Support steps, not one tool per endpoint: find a customer with their tickets,
 * read a ticket, hand a conversation to the team, and reply / note / assign /
 * tag / open-close-snooze a ticket.
 *
 * Env (injected by the plugin worker):
 *   GORGIAS_SUBDOMAIN      "acme" for https://acme.gorgias.com
 *   GORGIAS_AUTHORIZATION  full Authorization header (Basic email:API key, or Bearer OAuth token)
 */

const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { StdioServerTransport } = require("@modelcontextprotocol/sdk/server/stdio.js");
const { applyToolRisk } = require("@hay/plugin-sdk/tool-risk");
const toolRisk = require("./tool-risk");

const { registerCustomerTools } = require("./tools/customers");
const { registerTicketTools } = require("./tools/tickets");
const { registerTeamTools } = require("./tools/team");

function createServer() {
  const server = applyToolRisk(new McpServer({ name: "gorgias", version: "1.0.0" }), toolRisk);
  registerCustomerTools(server);
  registerTicketTools(server);
  registerTeamTools(server);
  return server;
}

async function main() {
  if (!process.env.GORGIAS_SUBDOMAIN || !process.env.GORGIAS_AUTHORIZATION) {
    console.error(
      "ERROR: GORGIAS_SUBDOMAIN and GORGIAS_AUTHORIZATION environment variables are required",
    );
    process.exit(1);
  }
  await createServer().connect(new StdioServerTransport());
  console.error("[gorgias] MCP server started");
}

if (require.main === module) {
  main().catch((err) => {
    console.error("Gorgias MCP server failed to start:", err);
    process.exit(1);
  });
}

module.exports = { createServer };
