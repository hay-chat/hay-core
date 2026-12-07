#!/usr/bin/env node
/**
 * Local Node MCP server for Loggi (Brazilian carrier): package tracking and
 * freight quotes over the Loggi REST API (https://docs.api.loggi.com).
 *
 * Plain CommonJS on native fetch, spawned over stdio by src/index.ts.
 * stdout carries JSON-RPC only — log to stderr, and never log credentials or
 * the access token.
 *
 * Env (injected by the plugin worker):
 *   LOGGI_CLIENT_ID / LOGGI_CLIENT_SECRET  Hay.chat's Loggi integrator credentials
 *   LOGGI_INTEGRATION_CODE                 the merchant's integration code
 *   LOGGI_ORIGIN_CEP / _STREET / _CITY / _STATE   optional ship-from address for quotes
 *   STALE_TRACKING_DOMESTIC_DAYS           optional stale-tracking threshold (default 5)
 */

const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { StdioServerTransport } = require("@modelcontextprotocol/sdk/server/stdio.js");
const { applyToolRisk } = require("@hay/plugin-sdk/tool-risk");
const toolRisk = require("./tool-risk");
const { registerShippingTools } = require("./tools/shipping");

const REQUIRED_ENV = ["LOGGI_CLIENT_ID", "LOGGI_CLIENT_SECRET", "LOGGI_INTEGRATION_CODE"];

function createServer() {
  const server = applyToolRisk(new McpServer({ name: "loggi", version: "1.0.0" }), toolRisk);
  registerShippingTools(server);
  return server;
}

async function main() {
  const missing = REQUIRED_ENV.filter((name) => !(process.env[name] || "").trim());
  if (missing.length) {
    console.error(`ERROR: ${missing.join(", ")} required`);
    process.exit(1);
  }
  await createServer().connect(new StdioServerTransport());
  console.error("[loggi] MCP server started");
}

if (require.main === module) {
  main().catch((err) => {
    console.error("Loggi MCP server failed to start:", err?.message || String(err));
    process.exit(1);
  });
}

module.exports = { createServer };
