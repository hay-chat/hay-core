#!/usr/bin/env node
/**
 * Local Node MCP server for Appmax (Brazilian payment gateway for dropshipping
 * stores and infoproducts).
 *
 * Exposes the steps of a payment-support playbook: open one order by number
 * (for the customer who placed it), find the verified customer's subscriptions
 * and the orders they created, refund a card or Pix order (held for approval)
 * and follow the refund. Plain CommonJS on native fetch; stdout carries
 * JSON-RPC only, so logs go to stderr.
 *
 * Env (injected by the plugin worker):
 *   APPMAX_CLIENT_ID, APPMAX_CLIENT_SECRET  the store's merchant credentials
 *   APPMAX_ENVIRONMENT                      "production" (default) or "sandbox"
 */

const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { StdioServerTransport } = require("@modelcontextprotocol/sdk/server/stdio.js");
const { applyToolRisk } = require("@hay/plugin-sdk/tool-risk");
const toolRisk = require("./tool-risk");
const { registerOrderTools } = require("./tools/orders");
const { registerSubscriptionTools } = require("./tools/subscriptions");

function createServer() {
  const server = applyToolRisk(new McpServer({ name: "appmax", version: "1.0.0" }), toolRisk);
  registerOrderTools(server);
  registerSubscriptionTools(server);
  return server;
}

async function main() {
  const missing = ["APPMAX_CLIENT_ID", "APPMAX_CLIENT_SECRET"].filter((name) => !process.env[name]);
  if (missing.length) {
    console.error(`ERROR: ${missing.join(", ")} required`);
    process.exit(1);
  }
  await createServer().connect(new StdioServerTransport());
  console.error("[appmax] MCP server started");
}

if (require.main === module) {
  main().catch((err) => {
    console.error("Appmax MCP server failed to start:", err);
    process.exit(1);
  });
}

module.exports = { createServer };
