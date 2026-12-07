#!/usr/bin/env node
/**
 * Local Node MCP server for a Magalu marketplace seller: orders, deliveries
 * and tracking, SAC tickets.
 *
 * Plain CommonJS on native fetch, spawned over stdio by src/index.ts.
 * stdout carries JSON-RPC only — log to stderr.
 *
 * Env (injected by the plugin worker):
 *   MAGALU_ACCESS_TOKEN    OAuth access token (required)
 *   MAGALU_TICKET_AUTHOR   author name recorded on ticket replies (optional)
 */

const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { StdioServerTransport } = require("@modelcontextprotocol/sdk/server/stdio.js");
const { applyToolRisk } = require("@hay/plugin-sdk/tool-risk");
const toolRisk = require("./tool-risk");
const { registerOrderTools } = require("./tools/orders");
const { registerTicketTools } = require("./tools/tickets");

function registerAllTools(server) {
  registerOrderTools(server);
  registerTicketTools(server);
  return server;
}

function createServer() {
  return registerAllTools(applyToolRisk(new McpServer({ name: "magalu", version: "1.0.0" }), toolRisk));
}

async function main() {
  if (!process.env.MAGALU_ACCESS_TOKEN) {
    console.error("ERROR: MAGALU_ACCESS_TOKEN is required");
    process.exit(1);
  }
  await createServer().connect(new StdioServerTransport());
  console.error("[magalu] MCP server started");
}

if (require.main === module) {
  main().catch((err) => {
    console.error("Magalu MCP server failed to start:", err);
    process.exit(1);
  });
}

module.exports = { createServer, registerAllTools };
