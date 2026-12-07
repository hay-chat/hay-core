#!/usr/bin/env node
/**
 * Local Node MCP server for Bling (Brazilian ERP), API v3.
 *
 * The support steps a customer-facing agent needs, not one tool per endpoint:
 * find a customer's orders, open one order (status, sales channel, items,
 * invoice, tracking codes), track its shipment, get its NF-e, search products
 * and stock, read and update the customer's contact data, add an internal
 * order note. Every order/customer read is checked against the verified
 * customer or the email/phone/CPF the shopper gave.
 *
 * Plain CommonJS on native fetch, spawned over stdio by src/index.ts.
 * stdout carries JSON-RPC only: log to stderr.
 *
 * Env (injected by the plugin worker):
 *   BLING_ACCESS_TOKEN            OAuth access token
 *   STALE_TRACKING_DOMESTIC_DAYS  optional stale-tracking threshold (default 5)
 */

const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { StdioServerTransport } = require("@modelcontextprotocol/sdk/server/stdio.js");
const { applyToolRisk } = require("@hay/plugin-sdk/tool-risk");
const toolRisk = require("./tool-risk");

const { registerOrderTools } = require("./tools/orders");
const { registerInvoiceTools } = require("./tools/invoices");
const { registerCustomerTools } = require("./tools/customers");
const { registerProductTools } = require("./tools/products");

function createServer() {
  const server = applyToolRisk(new McpServer({ name: "bling", version: "1.0.0" }), toolRisk);
  registerOrderTools(server);
  registerInvoiceTools(server);
  registerCustomerTools(server);
  registerProductTools(server);
  return server;
}

async function main() {
  if (!process.env.BLING_ACCESS_TOKEN) {
    console.error("ERROR: BLING_ACCESS_TOKEN environment variable is required");
    process.exit(1);
  }
  await createServer().connect(new StdioServerTransport());
  console.error("[bling] MCP server started");
}

if (require.main === module) {
  main().catch((err) => {
    console.error("Bling MCP server failed to start:", err);
    process.exit(1);
  });
}

module.exports = { createServer };
