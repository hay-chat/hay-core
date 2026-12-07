#!/usr/bin/env node
/**
 * Local Node MCP server for Hotmart (support for course and infoproduct sellers).
 *
 * Exposes the steps of a buyer-support playbook, not one tool per Hotmart
 * endpoint: find a buyer's purchases, explain a purchase's status, resend a
 * boleto, refund within the guarantee, check and cancel/reactivate
 * subscriptions, and check Members Area access. Each tool checks who it acts
 * for (lib/access.js) and enforces Hotmart's rules before writing.
 *
 * Env (injected by the plugin worker):
 *   HOTMART_CLIENT_ID, HOTMART_CLIENT_SECRET, HOTMART_BASIC_TOKEN  developer credential
 *   HOTMART_SANDBOX           "true" to use the sandbox environment
 *   HOTMART_CLUB_SUBDOMAINS   comma-separated Members Area subdomains (optional)
 */

const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { StdioServerTransport } = require("@modelcontextprotocol/sdk/server/stdio.js");
const { applyToolRisk } = require("@hay/plugin-sdk/tool-risk");
const toolRisk = require("./tool-risk");

const { registerPurchaseTools } = require("./tools/purchases");
const { registerSubscriptionTools } = require("./tools/subscriptions");
const { registerClubTools } = require("./tools/club");

function createServer() {
  const server = applyToolRisk(new McpServer({ name: "hotmart", version: "1.0.0" }), toolRisk);
  registerPurchaseTools(server);
  registerSubscriptionTools(server);
  registerClubTools(server);
  return server;
}

async function main() {
  const required = ["HOTMART_CLIENT_ID", "HOTMART_CLIENT_SECRET", "HOTMART_BASIC_TOKEN"];
  const missing = required.filter((name) => !process.env[name]);
  if (missing.length) {
    console.error(`ERROR: ${missing.join(", ")} required`);
    process.exit(1);
  }
  await createServer().connect(new StdioServerTransport());
  console.error("[hotmart] MCP server started");
}

if (require.main === module) {
  main().catch((err) => {
    console.error("Hotmart MCP server failed to start:", err);
    process.exit(1);
  });
}

module.exports = { createServer };
