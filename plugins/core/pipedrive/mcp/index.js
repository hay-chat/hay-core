#!/usr/bin/env node
/**
 * Local Node MCP server for Pipedrive.
 *
 * Seven tools, one per support step (recognise the customer, keep their contact
 * up to date, open or move a deal, log a note, schedule a follow-up, turn the
 * chat into a lead), not one per Pipedrive endpoint.
 *
 * Env (injected by the plugin worker):
 *   PIPEDRIVE_API_BASE      https://<company>.pipedrive.com (OAuth api_domain or the company domain)
 *   PIPEDRIVE_ACCESS_TOKEN  OAuth access token (Bearer), or
 *   PIPEDRIVE_API_TOKEN     personal API token (x-api-token header)
 */

const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { StdioServerTransport } = require("@modelcontextprotocol/sdk/server/stdio.js");
const { applyToolRisk } = require("@hay/plugin-sdk/tool-risk");
const toolRisk = require("./tool-risk");

const { registerContactTools } = require("./tools/contacts");
const { registerDealTools } = require("./tools/deals");
const { registerLeadTools } = require("./tools/leads");
const { registerActivityTools } = require("./tools/activities");

function createServer() {
  const server = applyToolRisk(new McpServer({ name: "pipedrive", version: "1.0.0" }), toolRisk);
  registerContactTools(server);
  registerDealTools(server);
  registerLeadTools(server);
  registerActivityTools(server);
  return server;
}

async function main() {
  const hasToken = process.env.PIPEDRIVE_ACCESS_TOKEN || process.env.PIPEDRIVE_API_TOKEN;
  if (!process.env.PIPEDRIVE_API_BASE || !hasToken) {
    console.error(
      "ERROR: PIPEDRIVE_API_BASE and PIPEDRIVE_ACCESS_TOKEN or PIPEDRIVE_API_TOKEN are required",
    );
    process.exit(1);
  }
  await createServer().connect(new StdioServerTransport());
  console.error("[pipedrive] MCP server started");
}

if (require.main === module) {
  main().catch((err) => {
    console.error("Pipedrive MCP server failed to start:", err);
    process.exit(1);
  });
}

module.exports = { createServer };
