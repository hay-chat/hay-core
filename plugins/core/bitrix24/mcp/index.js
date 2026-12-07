#!/usr/bin/env node
/**
 * Local Node MCP server for Bitrix24 CRM.
 *
 * Playbook-step tools for a customer-facing agent, not one tool per REST
 * method: recognise the customer (contacts + leads + open deals), capture a
 * lead without duplicates, update a contact, open or move a deal, add a
 * timeline comment and schedule a follow-up. Access rules live in lib/access.js.
 *
 * Env (injected by the plugin worker):
 *   BITRIX24_WEBHOOK_URL  https://<portal>/rest/<userId>/<code>  (secret; never logged)
 */

const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { StdioServerTransport } = require("@modelcontextprotocol/sdk/server/stdio.js");
const { applyToolRisk } = require("@hay/plugin-sdk/tool-risk");
const toolRisk = require("./tool-risk");

const { registerCustomerTools } = require("./tools/customers");
const { registerLeadTools } = require("./tools/leads");
const { registerDealTools } = require("./tools/deals");
const { registerActivityTools } = require("./tools/activity");

function createServer() {
  const server = applyToolRisk(new McpServer({ name: "bitrix24", version: "1.0.0" }), toolRisk);
  registerCustomerTools(server);
  registerLeadTools(server);
  registerDealTools(server);
  registerActivityTools(server);
  return server;
}

async function main() {
  if (!process.env.BITRIX24_WEBHOOK_URL) {
    console.error("ERROR: BITRIX24_WEBHOOK_URL environment variable is required");
    process.exit(1);
  }
  await createServer().connect(new StdioServerTransport());
  console.error("[bitrix24] MCP server started");
}

if (require.main === module) {
  main().catch((err) => {
    // Never print the error object: a fetch error can carry the webhook URL.
    console.error("Bitrix24 MCP server failed to start:", err?.name || "Error");
    process.exit(1);
  });
}

module.exports = { createServer };
