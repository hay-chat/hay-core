#!/usr/bin/env node
/**
 * Local Node MCP server for Movidesk.
 *
 * Exposes the steps of a help-desk playbook, not one tool per Movidesk
 * endpoint: find the customer with their recent tickets, read a ticket, open a
 * ticket for the team, add a public reply and an internal note. See
 * .claude/skills/build-plugin/reference/tool-design.md.
 *
 * Env (injected by the plugin worker):
 *   MOVIDESK_TOKEN     the account's API key (sent as the `token` query parameter)
 *   MOVIDESK_AGENT_ID  the person id of the Movidesk agent Hay.chat writes as
 */

const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { StdioServerTransport } = require("@modelcontextprotocol/sdk/server/stdio.js");
const { applyToolRisk } = require("@hay/plugin-sdk/tool-risk");
const toolRisk = require("./tool-risk");

const { registerCustomerTools } = require("./tools/customers");
const { registerTicketTools } = require("./tools/tickets");

function createServer() {
  const server = applyToolRisk(new McpServer({ name: "movidesk", version: "1.0.0" }), toolRisk);
  registerCustomerTools(server);
  registerTicketTools(server);
  return server;
}

async function main() {
  if (!process.env.MOVIDESK_TOKEN || !process.env.MOVIDESK_AGENT_ID) {
    console.error("ERROR: MOVIDESK_TOKEN and MOVIDESK_AGENT_ID are required");
    process.exit(1);
  }
  await createServer().connect(new StdioServerTransport());
  console.error("[movidesk] MCP server started");
}

if (require.main === module) {
  main().catch((err) => {
    // The message only: never the environment or a request URL (it carries the key).
    console.error("Movidesk MCP server failed to start:", err?.message || String(err));
    process.exit(1);
  });
}

module.exports = { createServer };
