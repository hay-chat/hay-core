#!/usr/bin/env node
/**
 * Local Node MCP server for Zoho CRM (REST API v8).
 *
 * Seven tools, one per support step, not one per Zoho endpoint: recognise the
 * customer, keep their details up to date, turn a sales question into a lead,
 * open or move a deal, write a note and create a follow-up task for the team.
 *
 * Env (injected by the plugin worker, see src/mcp-process.ts):
 *   ZOHO_CRM_API_DOMAIN         the account's API domain (OAuth `api_domain`), e.g. https://www.zohoapis.eu
 *   ZOHO_CRM_ACCESS_TOKEN       OAuth access token
 *   ZOHO_CRM_LEAD_SOURCE        optional Lead_Source for leads created from chat
 *   ZOHO_CRM_DEFAULT_PIPELINE   optional pipeline for new deals
 */

const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { StdioServerTransport } = require("@modelcontextprotocol/sdk/server/stdio.js");
const { applyToolRisk } = require("@hay/plugin-sdk/tool-risk");
const toolRisk = require("./tool-risk");

const { registerCustomerTools } = require("./tools/customers");
const { registerLeadTools } = require("./tools/leads");
const { registerDealTools } = require("./tools/deals");
const { registerActivityTools } = require("./tools/activities");

function createServer() {
  const server = applyToolRisk(new McpServer({ name: "zoho-crm", version: "1.0.0" }), toolRisk);
  registerCustomerTools(server);
  registerLeadTools(server);
  registerDealTools(server);
  registerActivityTools(server);
  return server;
}

async function main() {
  if (!process.env.ZOHO_CRM_API_DOMAIN || !process.env.ZOHO_CRM_ACCESS_TOKEN) {
    console.error("ERROR: ZOHO_CRM_API_DOMAIN and ZOHO_CRM_ACCESS_TOKEN are required");
    process.exit(1);
  }
  await createServer().connect(new StdioServerTransport());
  console.error("[zoho-crm] MCP server started");
}

if (require.main === module) {
  main().catch((err) => {
    console.error("Zoho CRM MCP server failed to start:", err);
    process.exit(1);
  });
}

module.exports = { createServer };
