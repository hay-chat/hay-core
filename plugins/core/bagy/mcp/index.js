#!/usr/bin/env node
/**
 * Local Node MCP server for Bagy.
 *
 * Exposes the support actions a customer-facing agent needs, not one tool per
 * REST endpoint: find a customer and their orders (email or CPF/CNPJ), open an
 * order (status, items, payment, tracking), cancel it before dispatch (held for
 * approval) and answer product price and stock questions.
 *
 * Plain CommonJS on native fetch, spawned over stdio by src/index.ts.
 * stdout carries JSON-RPC only — log to stderr.
 *
 * Env (injected by the plugin worker):
 *   BAGY_API_ADDRESS, BAGY_ACCESS_TOKEN (the worker renews it and restarts this process)
 */

const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { StdioServerTransport } = require("@modelcontextprotocol/sdk/server/stdio.js");
const { applyToolRisk } = require("@hay/plugin-sdk/tool-risk");
const toolRisk = require("./tool-risk");

const { registerCustomerTools } = require("./tools/customers");
const { registerOrderTools } = require("./tools/orders");
const { registerProductTools } = require("./tools/products");

function createServer() {
  const server = applyToolRisk(new McpServer({ name: "bagy", version: "1.0.0" }), toolRisk);
  registerCustomerTools(server);
  registerOrderTools(server);
  registerProductTools(server);
  return server;
}

async function main() {
  if (!process.env.BAGY_API_ADDRESS || !process.env.BAGY_ACCESS_TOKEN) {
    console.error("ERROR: BAGY_API_ADDRESS and BAGY_ACCESS_TOKEN are required");
    process.exit(1);
  }
  await createServer().connect(new StdioServerTransport());
  console.error("[bagy] MCP server started");
}

if (require.main === module) {
  main().catch((err) => {
    console.error("Bagy MCP server failed to start:", err);
    process.exit(1);
  });
}

module.exports = { createServer };
