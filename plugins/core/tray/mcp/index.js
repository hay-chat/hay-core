#!/usr/bin/env node
/**
 * Local Node MCP server for Tray Commerce.
 *
 * Exposes the support actions a customer-facing agent needs, not one tool per
 * REST endpoint: find a customer and their orders (email or CPF/CNPJ), open an
 * order, track it, cancel it before dispatch, move it to another store status,
 * note it, and answer product and stock questions.
 *
 * Plain CommonJS on native fetch, spawned over stdio by src/index.ts.
 * stdout carries JSON-RPC only — log to stderr.
 *
 * Env (injected by the plugin worker):
 *   TRAY_API_ADDRESS, TRAY_ACCESS_TOKEN (the worker renews it and restarts this process)
 */

const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { StdioServerTransport } = require("@modelcontextprotocol/sdk/server/stdio.js");
const { applyToolRisk } = require("@hay/plugin-sdk/tool-risk");
const toolRisk = require("./tool-risk");

const { registerCustomerTools } = require("./tools/customers");
const { registerOrderTools } = require("./tools/orders");
const { registerProductTools } = require("./tools/products");

function createServer() {
  const server = applyToolRisk(new McpServer({ name: "tray", version: "1.0.0" }), toolRisk);
  registerCustomerTools(server);
  registerOrderTools(server);
  registerProductTools(server);
  return server;
}

async function main() {
  if (!process.env.TRAY_API_ADDRESS || !process.env.TRAY_ACCESS_TOKEN) {
    console.error("ERROR: TRAY_API_ADDRESS and TRAY_ACCESS_TOKEN are required");
    process.exit(1);
  }
  await createServer().connect(new StdioServerTransport());
  console.error("[tray] MCP server started");
}

if (require.main === module) {
  main().catch((err) => {
    console.error("Tray MCP server failed to start:", err);
    process.exit(1);
  });
}

module.exports = { createServer };
