#!/usr/bin/env node
/**
 * Local Node MCP server for a Mercado Livre seller: sales, Mercado Envios
 * tracking, pre-sale questions, listings, claims and post-sale messages.
 *
 * Plain CommonJS on native fetch, spawned over stdio by src/index.ts.
 * stdout carries JSON-RPC only — log to stderr.
 *
 * Env (injected by the plugin worker): MERCADOLIVRE_ACCESS_TOKEN (OAuth).
 */

const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { StdioServerTransport } = require("@modelcontextprotocol/sdk/server/stdio.js");
const { applyToolRisk } = require("@hay/plugin-sdk/tool-risk");
const toolRisk = require("./tool-risk");
const { registerOrderTools } = require("./tools/orders");
const { registerQuestionTools } = require("./tools/questions");
const { registerItemTools } = require("./tools/items");
const { registerClaimTools } = require("./tools/claims");
const { registerMessageTools } = require("./tools/messages");

function registerAllTools(server) {
  registerOrderTools(server);
  registerQuestionTools(server);
  registerItemTools(server);
  registerClaimTools(server);
  registerMessageTools(server);
  return server;
}

function createServer() {
  return registerAllTools(
    applyToolRisk(new McpServer({ name: "mercado-livre", version: "1.0.0" }), toolRisk),
  );
}

async function main() {
  if (!process.env.MERCADOLIVRE_ACCESS_TOKEN) {
    console.error("ERROR: MERCADOLIVRE_ACCESS_TOKEN is required");
    process.exit(1);
  }
  await createServer().connect(new StdioServerTransport());
  console.error("[mercado-livre] MCP server started");
}

if (require.main === module) {
  main().catch((err) => {
    console.error("Mercado Livre MCP server failed to start:", err);
    process.exit(1);
  });
}

module.exports = { createServer, registerAllTools };
