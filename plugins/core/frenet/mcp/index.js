#!/usr/bin/env node
/**
 * Local Node MCP server for Frenet (Brazilian shipping gateway): freight
 * quotes, multi-carrier tracking, the account's carriers and CEP lookup over the
 * Frenet REST API (https://docs.frenet.com.br).
 *
 * Plain CommonJS on native fetch, spawned over stdio by src/index.ts.
 * stdout carries JSON-RPC only — log to stderr.
 *
 * Env (injected by the plugin worker):
 *   FRENET_TOKEN                  the merchant's Frenet API token
 *   FRENET_ORIGIN_CEP             optional default ship-from CEP for quotes
 *   STALE_TRACKING_DOMESTIC_DAYS  optional stale-tracking threshold (default 5)
 */

const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { StdioServerTransport } = require("@modelcontextprotocol/sdk/server/stdio.js");
const { applyToolRisk } = require("@hay/plugin-sdk/tool-risk");
const toolRisk = require("./tool-risk");
const { registerShippingTools } = require("./tools/shipping");

function createServer() {
  const server = applyToolRisk(new McpServer({ name: "frenet", version: "1.0.0" }), toolRisk);
  registerShippingTools(server);
  return server;
}

async function main() {
  if (!process.env.FRENET_TOKEN) {
    console.error("ERROR: FRENET_TOKEN is required");
    process.exit(1);
  }
  await createServer().connect(new StdioServerTransport());
  console.error("[frenet] MCP server started");
}

if (require.main === module) {
  main().catch((err) => {
    console.error("Frenet MCP server failed to start:", err);
    process.exit(1);
  });
}

module.exports = { createServer };
