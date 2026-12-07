#!/usr/bin/env node
/**
 * Local Node MCP server for Wake Commerce (formerly Fbits).
 *
 * Exposes the read-only support actions a customer-facing agent needs, not one
 * tool per REST endpoint: an order merges the order, its status history, its
 * tracking/invoice rows and the store's status and payment names; a product
 * search merges price and stock per variant.
 *
 * Plain CommonJS on native fetch, spawned over stdio by src/index.ts.
 * stdout carries JSON-RPC only — log to stderr.
 *
 * Env (injected by the plugin worker):
 *   WAKE_API_TOKEN   the store's API token
 */

const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { StdioServerTransport } = require("@modelcontextprotocol/sdk/server/stdio.js");
const { applyToolRisk } = require("@hay/plugin-sdk/tool-risk");
const toolRisk = require("./tool-risk");

const { registerOrderTools } = require("./tools/orders");
const { registerCustomerTools } = require("./tools/customers");
const { registerProductTools } = require("./tools/products");

function createServer() {
  const server = applyToolRisk(new McpServer({ name: "wake", version: "1.0.0" }), toolRisk);
  registerOrderTools(server);
  registerCustomerTools(server);
  registerProductTools(server);
  return server;
}

async function main() {
  if (!process.env.WAKE_API_TOKEN) {
    console.error("ERROR: WAKE_API_TOKEN is required");
    process.exit(1);
  }
  await createServer().connect(new StdioServerTransport());
  console.error("[wake] MCP server started");
}

if (require.main === module) {
  main().catch((err) => {
    console.error("Wake Commerce MCP server failed to start:", err);
    process.exit(1);
  });
}

module.exports = { createServer };
