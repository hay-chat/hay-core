#!/usr/bin/env node
/**
 * Local Node MCP server for Omie ERP (https://developer.omie.com.br/service-list/).
 *
 * Six read tools, one per support step, not one per endpoint: find the
 * customer, list their orders, get an order, get the NF-e with its DANFE and
 * XML links, list their receivables with the boleto link, and search products
 * with stock.
 *
 * Env (injected by the plugin worker):
 *   OMIE_APP_KEY     the company's App Key
 *   OMIE_APP_SECRET  the company's App Secret
 */

const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { StdioServerTransport } = require("@modelcontextprotocol/sdk/server/stdio.js");
const { applyToolRisk } = require("@hay/plugin-sdk/tool-risk");
const toolRisk = require("./tool-risk");

const { registerCustomerTools } = require("./tools/customers");
const { registerOrderTools } = require("./tools/orders");
const { registerInvoiceTools } = require("./tools/invoices");
const { registerReceivableTools } = require("./tools/receivables");
const { registerProductTools } = require("./tools/products");

function createServer() {
  const server = applyToolRisk(new McpServer({ name: "omie", version: "1.0.0" }), toolRisk);
  registerCustomerTools(server);
  registerOrderTools(server);
  registerInvoiceTools(server);
  registerReceivableTools(server);
  registerProductTools(server);
  return server;
}

async function main() {
  if (!process.env.OMIE_APP_KEY || !process.env.OMIE_APP_SECRET) {
    console.error("ERROR: OMIE_APP_KEY and OMIE_APP_SECRET environment variables are required");
    process.exit(1);
  }
  await createServer().connect(new StdioServerTransport());
  console.error("[omie] MCP server started");
}

if (require.main === module) {
  main().catch((err) => {
    console.error("Omie MCP server failed to start:", err);
    process.exit(1);
  });
}

module.exports = { createServer };
