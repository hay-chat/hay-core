#!/usr/bin/env node
/**
 * Local Node MCP server for Asaas: the payment_provider contract
 * (@hay/plugin-sdk/payment-provider) plus customer, subscription and
 * create-charge tools over the Asaas REST API v3.
 *
 * Plain CommonJS on native fetch, spawned over stdio by src/index.ts.
 * stdout carries JSON-RPC only — log to stderr.
 *
 * Env (injected by the plugin worker): ASAAS_API_KEY, ASAAS_SANDBOX ("true"/"false").
 */

const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { StdioServerTransport } = require("@modelcontextprotocol/sdk/server/stdio.js");
const { applyToolRisk } = require("@hay/plugin-sdk/tool-risk");
const toolRisk = require("./tool-risk");
const { registerPaymentTools } = require("./tools/payments");
const { registerCustomerTools } = require("./tools/customers");

function registerAll(server) {
  registerCustomerTools(server);
  registerPaymentTools(server);
  return server;
}

function createServer() {
  return registerAll(applyToolRisk(new McpServer({ name: "asaas", version: "1.0.0" }), toolRisk));
}

async function main() {
  if (!process.env.ASAAS_API_KEY) {
    console.error("ERROR: ASAAS_API_KEY is required");
    process.exit(1);
  }
  await createServer().connect(new StdioServerTransport());
  console.error(
    `[asaas] MCP server started (${process.env.ASAAS_SANDBOX === "true" ? "sandbox" : "production"})`,
  );
}

if (require.main === module) {
  main().catch((err) => {
    console.error("Asaas MCP server failed to start:", err);
    process.exit(1);
  });
}

module.exports = { createServer, registerAll };
