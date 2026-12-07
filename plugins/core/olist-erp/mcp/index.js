#!/usr/bin/env node
/**
 * Local Node MCP server for Olist ERP (formerly Tiny ERP), API v3.
 *
 * Seven tools, one per support step, not one per endpoint: find a customer's
 * orders, get an order (status, items, invoice, tracking), get an invoice,
 * search products with stock, find and update the customer's contact, and add
 * an internal note to an order.
 *
 * Env (injected by the plugin worker):
 *   OLIST_ERP_ACCESS_TOKEN        OAuth2 access token
 *   STALE_TRACKING_DOMESTIC_DAYS  optional stale-tracking threshold (default 5)
 */

const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { StdioServerTransport } = require("@modelcontextprotocol/sdk/server/stdio.js");
const { applyToolRisk } = require("@hay/plugin-sdk/tool-risk");
const toolRisk = require("./tool-risk");

const { registerOrderTools } = require("./tools/orders");
const { registerInvoiceTools } = require("./tools/invoices");
const { registerProductTools } = require("./tools/products");
const { registerContactTools } = require("./tools/contacts");

function createServer() {
  const server = applyToolRisk(new McpServer({ name: "olist-erp", version: "1.0.0" }), toolRisk);
  registerOrderTools(server);
  registerInvoiceTools(server);
  registerProductTools(server);
  registerContactTools(server);
  return server;
}

async function main() {
  if (!process.env.OLIST_ERP_ACCESS_TOKEN) {
    console.error("ERROR: OLIST_ERP_ACCESS_TOKEN environment variable is required");
    process.exit(1);
  }
  await createServer().connect(new StdioServerTransport());
  console.error("[olist-erp] MCP server started");
}

if (require.main === module) {
  main().catch((err) => {
    console.error("Olist ERP MCP server failed to start:", err);
    process.exit(1);
  });
}

module.exports = { createServer };
