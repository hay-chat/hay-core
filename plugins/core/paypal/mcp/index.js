#!/usr/bin/env node
/**
 * Local Node MCP server for PayPal: the payment_provider contract
 * (@hay/plugin-sdk/payment-provider) over the PayPal REST API, plus dispute
 * status and invoices.
 *
 * Plain CommonJS on native fetch, spawned over stdio by src/index.ts.
 * stdout carries JSON-RPC only — log to stderr.
 *
 * Env (injected by the plugin worker): PAYPAL_CLIENT_ID, PAYPAL_CLIENT_SECRET,
 * PAYPAL_SANDBOX ("true" for api-m.sandbox.paypal.com).
 */

const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { StdioServerTransport } = require("@modelcontextprotocol/sdk/server/stdio.js");
const { applyToolRisk } = require("@hay/plugin-sdk/tool-risk");
const toolRisk = require("./tool-risk");
const { registerPaymentTools } = require("./tools/payments");
const { registerDisputeTools } = require("./tools/disputes");
const { registerInvoiceTools } = require("./tools/invoices");

function createServer() {
  const server = applyToolRisk(new McpServer({ name: "paypal", version: "1.0.0" }), toolRisk);
  registerPaymentTools(server);
  registerDisputeTools(server);
  registerInvoiceTools(server);
  return server;
}

async function main() {
  if (!process.env.PAYPAL_CLIENT_ID || !process.env.PAYPAL_CLIENT_SECRET) {
    console.error("ERROR: PAYPAL_CLIENT_ID and PAYPAL_CLIENT_SECRET are required");
    process.exit(1);
  }
  await createServer().connect(new StdioServerTransport());
  console.error("[paypal] MCP server started");
}

if (require.main === module) {
  main().catch((err) => {
    console.error("PayPal MCP server failed to start:", err);
    process.exit(1);
  });
}

module.exports = { createServer };
