#!/usr/bin/env node
/**
 * Local Node MCP server for Attio.
 *
 * Eight tools, one per support step (recognise the customer, keep their contact
 * up to date, make sure their company is there, open or move a deal, log a
 * note, create a follow-up task, capture a lead on a list), not one per Attio
 * endpoint.
 *
 * Env (injected by the plugin worker):
 *   ATTIO_ACCESS_TOKEN         OAuth access token or workspace access token (required)
 *   ATTIO_DEFAULT_OWNER_EMAIL  workspace member who owns new deals and tasks (optional)
 *   ATTIO_LEAD_LIST            list attio_add_to_list uses when none is named (optional)
 */

const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { StdioServerTransport } = require("@modelcontextprotocol/sdk/server/stdio.js");
const { applyToolRisk } = require("@hay/plugin-sdk/tool-risk");
const toolRisk = require("./tool-risk");

const { registerContactTools } = require("./tools/contacts");
const { registerCompanyTools } = require("./tools/companies");
const { registerDealTools } = require("./tools/deals");
const { registerRecordTools } = require("./tools/records");
const { registerListTools } = require("./tools/lists");

function createServer() {
  const server = applyToolRisk(new McpServer({ name: "attio", version: "1.0.0" }), toolRisk);
  registerContactTools(server);
  registerCompanyTools(server);
  registerDealTools(server);
  registerRecordTools(server);
  registerListTools(server);
  return server;
}

async function main() {
  if (!process.env.ATTIO_ACCESS_TOKEN) {
    console.error("ERROR: ATTIO_ACCESS_TOKEN is required");
    process.exit(1);
  }
  await createServer().connect(new StdioServerTransport());
  console.error("[attio] MCP server started");
}

if (require.main === module) {
  main().catch((err) => {
    console.error("Attio MCP server failed to start:", err);
    process.exit(1);
  });
}

module.exports = { createServer };
