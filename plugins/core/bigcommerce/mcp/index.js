#!/usr/bin/env node
/**
 * Local Node MCP server for BigCommerce.
 *
 * Exposes the support actions a customer-facing agent needs, not one tool per
 * REST endpoint. The order read merges what one answer needs (order + items +
 * shipments + addresses), writes are bounded server-side (pre-dispatch only,
 * verified owner only, refunds never above what is left and only to an online
 * payment method).
 *
 * Plain CommonJS on native fetch, spawned over stdio by src/index.ts.
 * stdout carries JSON-RPC only: log to stderr.
 *
 * Env (injected by the plugin worker): BIGCOMMERCE_STORE_HASH, BIGCOMMERCE_ACCESS_TOKEN
 */

const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { StdioServerTransport } = require("@modelcontextprotocol/sdk/server/stdio.js");
const { applyToolRisk } = require("@hay/plugin-sdk/tool-risk");
const toolRisk = require("./tool-risk");

const { registerCustomerTools } = require("./tools/customers");
const { registerOrderTools } = require("./tools/orders");
const { registerRefundTools } = require("./tools/refunds");
const { registerProductTools } = require("./tools/products");

function createServer() {
  const server = applyToolRisk(new McpServer({ name: "bigcommerce", version: "1.0.0" }), toolRisk);
  registerCustomerTools(server);
  registerOrderTools(server);
  registerRefundTools(server);
  registerProductTools(server);
  return server;
}

async function main() {
  if (!process.env.BIGCOMMERCE_STORE_HASH || !process.env.BIGCOMMERCE_ACCESS_TOKEN) {
    console.error("ERROR: BIGCOMMERCE_STORE_HASH and BIGCOMMERCE_ACCESS_TOKEN are required");
    process.exit(1);
  }
  await createServer().connect(new StdioServerTransport());
  console.error("[bigcommerce] MCP server started");
}

if (require.main === module) {
  main().catch((err) => {
    console.error("BigCommerce MCP server failed to start:", err);
    process.exit(1);
  });
}

module.exports = { createServer };
