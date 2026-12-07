#!/usr/bin/env node
/**
 * Local Node MCP server for Iugu: the payment_provider contract
 * (@hay/plugin-sdk/payment-provider) plus customer billing, subscriptions,
 * invoice second copies and subscription cancellation over the Iugu REST API v1.
 *
 * Plain CommonJS on native fetch, spawned over stdio by src/index.ts.
 * stdout carries JSON-RPC only — log to stderr.
 *
 * Env (injected by the plugin worker): IUGU_API_TOKEN.
 */

const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { StdioServerTransport } = require("@modelcontextprotocol/sdk/server/stdio.js");
const { applyToolRisk } = require("@hay/plugin-sdk/tool-risk");
const toolRisk = require("./tool-risk");
const { registerInvoiceTools } = require("./tools/invoices");
const { registerCustomerTools } = require("./tools/customers");

function registerAll(server) {
  registerCustomerTools(server);
  registerInvoiceTools(server);
  return server;
}

function createServer() {
  return registerAll(applyToolRisk(new McpServer({ name: "iugu", version: "1.0.0" }), toolRisk));
}

async function main() {
  if (!process.env.IUGU_API_TOKEN) {
    console.error("ERROR: IUGU_API_TOKEN is required");
    process.exit(1);
  }
  await createServer().connect(new StdioServerTransport());
  console.error("[iugu] MCP server started");
}

if (require.main === module) {
  main().catch((err) => {
    console.error("Iugu MCP server failed to start:", err);
    process.exit(1);
  });
}

module.exports = { createServer, registerAll };
