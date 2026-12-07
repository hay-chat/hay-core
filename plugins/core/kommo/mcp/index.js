#!/usr/bin/env node
/**
 * Local Node MCP server for Kommo (formerly amoCRM), REST API v4.
 *
 * Seven tools, one per support step (find the customer, read their leads, list
 * pipelines, hand a conversation to sales as a lead, move a lead's stage, add a
 * note, create a task for the team), not one per Kommo endpoint.
 *
 * Env (injected by the plugin worker):
 *   KOMMO_API_BASE      https://<subdomain>.kommo.com
 *   KOMMO_ACCESS_TOKEN  long-lived token of a private integration (Bearer)
 */

const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { StdioServerTransport } = require("@modelcontextprotocol/sdk/server/stdio.js");
const { applyToolRisk } = require("@hay/plugin-sdk/tool-risk");
const toolRisk = require("./tool-risk");

const { registerContactTools } = require("./tools/contacts");
const { registerLeadTools } = require("./tools/leads");
const { registerRecordTools } = require("./tools/records");

function createServer() {
  const server = applyToolRisk(new McpServer({ name: "kommo", version: "1.0.0" }), toolRisk);
  registerContactTools(server);
  registerLeadTools(server);
  registerRecordTools(server);
  return server;
}

async function main() {
  if (!process.env.KOMMO_API_BASE || !process.env.KOMMO_ACCESS_TOKEN) {
    console.error("ERROR: KOMMO_API_BASE and KOMMO_ACCESS_TOKEN are required");
    process.exit(1);
  }
  await createServer().connect(new StdioServerTransport());
  console.error("[kommo] MCP server started");
}

if (require.main === module) {
  main().catch((err) => {
    console.error("Kommo MCP server failed to start:", err);
    process.exit(1);
  });
}

module.exports = { createServer };
