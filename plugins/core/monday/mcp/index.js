#!/usr/bin/env node
/**
 * Local Node MCP server for monday.com.
 *
 * Exposes support-playbook steps, not one tool per GraphQL field: list the
 * enabled boards, find items by what the customer said, read an item with its
 * latest updates, create an item, add an update, change a status. Every tool
 * works only on the boards the business listed in the plugin settings; writes
 * only on the ones marked writable.
 *
 * Env (injected by the plugin worker):
 *   MONDAY_ACCESS_TOKEN | MONDAY_API_TOKEN  OAuth access token or personal API token
 *   MONDAY_API_VERSION            API-Version header (default in lib/client.js)
 *   MONDAY_READ_BOARDS            readable boards
 *   MONDAY_WRITE_BOARDS           boards it may also change (optional)
 *   MONDAY_HIDDEN_COLUMNS         columns never read or written (optional)
 *   MONDAY_CUSTOMER_EMAIL_COLUMN  column holding the item's customer email (optional)
 */

const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { StdioServerTransport } = require("@modelcontextprotocol/sdk/server/stdio.js");
const { applyToolRisk } = require("@hay/plugin-sdk/tool-risk");
const toolRisk = require("./tool-risk");
const { registerBoardTools } = require("./tools/boards");
const { registerItemTools } = require("./tools/items");

function createServer() {
  const server = applyToolRisk(new McpServer({ name: "monday", version: "1.0.0" }), toolRisk);
  registerBoardTools(server);
  registerItemTools(server);
  return server;
}

async function main() {
  if (!process.env.MONDAY_ACCESS_TOKEN && !process.env.MONDAY_API_TOKEN) {
    console.error("ERROR: MONDAY_ACCESS_TOKEN or MONDAY_API_TOKEN is required");
    process.exit(1);
  }
  await createServer().connect(new StdioServerTransport());
  console.error("[monday] MCP server started");
}

if (require.main === module) {
  main().catch((err) => {
    console.error("monday.com MCP server failed to start:", err);
    process.exit(1);
  });
}

module.exports = { createServer };
