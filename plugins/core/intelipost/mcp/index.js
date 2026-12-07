#!/usr/bin/env node
/**
 * Local Node MCP server for Intelipost (Brazilian shipping management platform):
 * shipment tracking by tracking code or order number, and freight quotes over
 * the Intelipost REST API (https://docs.intelipost.com.br).
 *
 * Plain CommonJS on native fetch, spawned over stdio by src/index.ts.
 * stdout carries JSON-RPC only — log to stderr.
 *
 * Env (injected by the plugin worker):
 *   INTELIPOST_API_KEY            the merchant's Intelipost API key
 *   INTELIPOST_ORIGIN_CEP         optional default ship-from CEP for quotes
 *   STALE_TRACKING_DOMESTIC_DAYS  optional stale-tracking threshold (default 5)
 */

const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { StdioServerTransport } = require("@modelcontextprotocol/sdk/server/stdio.js");
const { applyToolRisk } = require("@hay/plugin-sdk/tool-risk");
const toolRisk = require("./tool-risk");
const { registerShippingTools } = require("./tools/shipping");

function createServer() {
  const server = applyToolRisk(new McpServer({ name: "intelipost", version: "1.0.0" }), toolRisk);
  registerShippingTools(server);
  return server;
}

async function main() {
  if (!process.env.INTELIPOST_API_KEY) {
    console.error("ERROR: INTELIPOST_API_KEY is required");
    process.exit(1);
  }
  await createServer().connect(new StdioServerTransport());
  console.error("[intelipost] MCP server started");
}

if (require.main === module) {
  main().catch((err) => {
    console.error("Intelipost MCP server failed to start:", err);
    process.exit(1);
  });
}

module.exports = { createServer };
