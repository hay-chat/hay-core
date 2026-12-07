#!/usr/bin/env node
/**
 * Local Node MCP server for Pagar.me: the payment_provider contract
 * (@hay/plugin-sdk/payment-provider) over the Pagar.me API v5, plus a verified
 * customer lookup.
 *
 * Plain CommonJS on native fetch, spawned over stdio by src/index.ts.
 * stdout carries JSON-RPC only — log to stderr.
 *
 * Env (injected by the plugin worker): PAGARME_SECRET_KEY.
 */

const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { StdioServerTransport } = require("@modelcontextprotocol/sdk/server/stdio.js");
const { applyToolRisk } = require("@hay/plugin-sdk/tool-risk");
const toolRisk = require("./tool-risk");
const { registerPaymentTools } = require("./tools/payments");
const { registerCustomerTools } = require("./tools/customers");

function createServer() {
  const server = applyToolRisk(new McpServer({ name: "pagarme", version: "1.0.0" }), toolRisk);
  registerPaymentTools(server);
  registerCustomerTools(server);
  return server;
}

async function main() {
  if (!process.env.PAGARME_SECRET_KEY) {
    console.error("ERROR: PAGARME_SECRET_KEY is required");
    process.exit(1);
  }
  await createServer().connect(new StdioServerTransport());
  console.error("[pagarme] MCP server started");
}

if (require.main === module) {
  main().catch((err) => {
    console.error("Pagar.me MCP server failed to start:", err);
    process.exit(1);
  });
}

module.exports = { createServer };
