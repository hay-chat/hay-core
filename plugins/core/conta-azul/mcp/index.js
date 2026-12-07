#!/usr/bin/env node
/**
 * Local Node MCP server for Conta Azul (Brazilian finance/ERP for small
 * businesses), on the current public API at https://api-v2.contaazul.com.
 *
 * The support steps a customer-facing agent needs, not one tool per endpoint:
 * find the customer, list their sales, open one sale (items, totals,
 * installments with the payment link), list their charges (open, overdue,
 * paid, with the boleto/Pix link) and look up products and services. All
 * tools only read. Customer data is returned only for the verified customer or
 * a shopper who gave the email or phone on the record (a CPF/CNPJ alone never
 * opens one).
 *
 * Plain CommonJS on native fetch, spawned over stdio by src/index.ts.
 * stdout carries JSON-RPC only: log to stderr.
 *
 * Env (injected by the plugin worker):
 *   CONTA_AZUL_ACCESS_TOKEN   OAuth access token
 */

const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { StdioServerTransport } = require("@modelcontextprotocol/sdk/server/stdio.js");
const { applyToolRisk } = require("@hay/plugin-sdk/tool-risk");
const toolRisk = require("./tool-risk");

const { registerCustomerTools } = require("./tools/customers");
const { registerSaleTools } = require("./tools/sales");
const { registerChargeTools } = require("./tools/charges");
const { registerCatalogTools } = require("./tools/catalog");

function createServer() {
  const server = applyToolRisk(new McpServer({ name: "conta-azul", version: "1.0.0" }), toolRisk);
  registerCustomerTools(server);
  registerSaleTools(server);
  registerChargeTools(server);
  registerCatalogTools(server);
  return server;
}

async function main() {
  if (!process.env.CONTA_AZUL_ACCESS_TOKEN) {
    console.error("ERROR: CONTA_AZUL_ACCESS_TOKEN environment variable is required");
    process.exit(1);
  }
  await createServer().connect(new StdioServerTransport());
  console.error("[conta-azul] MCP server started");
}

if (require.main === module) {
  main().catch((err) => {
    console.error("Conta Azul MCP server failed to start:", err);
    process.exit(1);
  });
}

module.exports = { createServer };
