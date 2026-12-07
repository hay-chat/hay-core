#!/usr/bin/env node
/**
 * Local Node MCP server for Google Sheets (Sheets API v4).
 *
 * Exposes support-playbook steps, not one tool per endpoint: list the enabled
 * tabs and their columns, find rows by what the customer said, log a request as
 * a new row, change the allowed columns on the customer's own row. Every tool
 * works only on the tabs the business listed in the plugin settings.
 *
 * Env (injected by the plugin worker, see src/index.ts and lib/settings.js):
 *   GOOGLE_SHEETS_ACCESS_TOKEN, GOOGLE_SHEETS_SPREADSHEET_ID, GOOGLE_SHEETS_TABS,
 *   GOOGLE_SHEETS_APPEND_TABS, GOOGLE_SHEETS_WRITABLE_COLUMNS,
 *   GOOGLE_SHEETS_OWNER_COLUMN, GOOGLE_SHEETS_HIDDEN_COLUMNS
 */

const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { StdioServerTransport } = require("@modelcontextprotocol/sdk/server/stdio.js");
const { applyToolRisk } = require("@hay/plugin-sdk/tool-risk");
const toolRisk = require("./tool-risk");
const { registerSheetTools } = require("./tools/sheets");
const { registerRowTools } = require("./tools/rows");

function createServer() {
  const server = applyToolRisk(new McpServer({ name: "google-sheets", version: "1.0.0" }), toolRisk);
  registerSheetTools(server);
  registerRowTools(server);
  return server;
}

async function main() {
  if (!process.env.GOOGLE_SHEETS_ACCESS_TOKEN || !process.env.GOOGLE_SHEETS_SPREADSHEET_ID) {
    console.error("ERROR: GOOGLE_SHEETS_ACCESS_TOKEN and GOOGLE_SHEETS_SPREADSHEET_ID are required");
    process.exit(1);
  }
  await createServer().connect(new StdioServerTransport());
  console.error("[google-sheets] MCP server started");
}

if (require.main === module) {
  main().catch((err) => {
    console.error("Google Sheets MCP server failed to start:", err);
    process.exit(1);
  });
}

module.exports = { createServer };
