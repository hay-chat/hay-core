#!/usr/bin/env node
/**
 * Local Node MCP server for Loja Integrada.
 *
 * Exposes the support actions a customer-facing agent needs, not one tool per
 * REST endpoint. Reads merge several endpoints (order + status history +
 * Enviali tracking; product + price + stock + variants), writes are bounded
 * server-side (identity match first, cancel only before dispatch, no money
 * statuses).
 *
 * Plain CommonJS on native fetch, spawned over stdio by src/index.ts.
 * stdout carries JSON-RPC only — log to stderr.
 *
 * Env (injected by the plugin worker):
 *   LOJA_INTEGRADA_API_KEY   the store's chave de API
 *   LOJA_INTEGRADA_APP_KEY   the integrator's chave de aplicação
 */

const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { StdioServerTransport } = require("@modelcontextprotocol/sdk/server/stdio.js");
const { applyToolRisk } = require("@hay/plugin-sdk/tool-risk");
const toolRisk = require("./tool-risk");

const { registerOrderTools } = require("./tools/orders");
const { registerCustomerTools } = require("./tools/customers");
const { registerProductTools } = require("./tools/products");

function createServer() {
  const server = applyToolRisk(new McpServer({ name: "loja-integrada", version: "1.0.0" }), toolRisk);
  registerOrderTools(server);
  registerCustomerTools(server);
  registerProductTools(server);
  return server;
}

async function main() {
  if (!process.env.LOJA_INTEGRADA_API_KEY || !process.env.LOJA_INTEGRADA_APP_KEY) {
    console.error("ERROR: LOJA_INTEGRADA_API_KEY and LOJA_INTEGRADA_APP_KEY are required");
    process.exit(1);
  }
  await createServer().connect(new StdioServerTransport());
  console.error("[loja-integrada] MCP server started");
}

if (require.main === module) {
  main().catch((err) => {
    console.error("Loja Integrada MCP server failed to start:", err);
    process.exit(1);
  });
}

module.exports = { createServer };
