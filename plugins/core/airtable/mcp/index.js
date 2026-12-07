#!/usr/bin/env node
/**
 * Local Node MCP server for Airtable.
 *
 * Exposes support-playbook steps, not one tool per endpoint: list the enabled
 * tables and their fields, find rows by what the customer said, add a row,
 * change fields on a row. Every tool works only on the tables the business
 * listed in the plugin settings; writes only on the ones marked writable.
 *
 * Env (injected by the plugin worker):
 *   AIRTABLE_API_TOKEN          personal access token
 *   AIRTABLE_TABLES             readable tables
 *   AIRTABLE_WRITABLE_TABLES    tables it may also change (optional)
 *   AIRTABLE_HIDDEN_FIELDS      fields never read or written (optional)
 *   AIRTABLE_OWNER_EMAIL_FIELD  field holding the row's customer email (optional)
 */

const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { StdioServerTransport } = require("@modelcontextprotocol/sdk/server/stdio.js");
const { applyToolRisk } = require("@hay/plugin-sdk/tool-risk");
const toolRisk = require("./tool-risk");
const { registerTableTools } = require("./tools/tables");
const { registerRecordTools } = require("./tools/records");

function createServer() {
  const server = applyToolRisk(new McpServer({ name: "airtable", version: "1.0.0" }), toolRisk);
  registerTableTools(server);
  registerRecordTools(server);
  return server;
}

async function main() {
  if (!process.env.AIRTABLE_API_TOKEN) {
    console.error("ERROR: AIRTABLE_API_TOKEN is required");
    process.exit(1);
  }
  await createServer().connect(new StdioServerTransport());
  console.error("[airtable] MCP server started");
}

if (require.main === module) {
  main().catch((err) => {
    console.error("Airtable MCP server failed to start:", err);
    process.exit(1);
  });
}

module.exports = { createServer };
