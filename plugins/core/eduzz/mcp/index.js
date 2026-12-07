#!/usr/bin/env node
/**
 * Local Node MCP server for Eduzz (Brazilian platform for digital products:
 * courses, ebooks, memberships, events).
 *
 * Exposes the steps of a buyer-support playbook, not one tool per endpoint:
 * find the buyer's purchases, open one sale (payment, payment link, refund
 * state), check subscriptions and the next charge, send the change-card email,
 * cancel a subscription, list products. Plain CommonJS on native fetch; stdout
 * carries JSON-RPC only, so logs go to stderr.
 *
 * Env (injected by the plugin worker):
 *   EDUZZ_CLIENT_ID, EDUZZ_CLIENT_SECRET  the producer's Eduzz app (client credentials)
 */

const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { StdioServerTransport } = require("@modelcontextprotocol/sdk/server/stdio.js");
const { applyToolRisk } = require("@hay/plugin-sdk/tool-risk");
const toolRisk = require("./tool-risk");
const { registerPurchaseTools } = require("./tools/purchases");
const { registerSubscriptionTools } = require("./tools/subscriptions");
const { registerProductTools } = require("./tools/products");

function createServer() {
  const server = applyToolRisk(new McpServer({ name: "eduzz", version: "1.0.0" }), toolRisk);
  registerPurchaseTools(server);
  registerSubscriptionTools(server);
  registerProductTools(server);
  return server;
}

async function main() {
  const missing = ["EDUZZ_CLIENT_ID", "EDUZZ_CLIENT_SECRET"].filter((name) => !process.env[name]);
  if (missing.length) {
    console.error(`ERROR: ${missing.join(", ")} required`);
    process.exit(1);
  }
  await createServer().connect(new StdioServerTransport());
  console.error("[eduzz] MCP server started");
}

if (require.main === module) {
  main().catch((err) => {
    console.error("Eduzz MCP server failed to start:", err);
    process.exit(1);
  });
}

module.exports = { createServer };
