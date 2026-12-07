#!/usr/bin/env node
/**
 * Local Node MCP server for Yampi.
 *
 * Exposes the support actions a customer-facing agent needs, not one tool per
 * REST endpoint. Reads merge what one answer needs (order + status history +
 * transactions + address), writes are bounded server-side (pre-dispatch only,
 * shopper identity checked on every order, card refunds only in full and only
 * after confirmation; Pix and boleto refunds are left to the merchant because
 * the API cannot make them).
 *
 * Plain CommonJS on native fetch, spawned over stdio by src/index.ts.
 * stdout carries JSON-RPC only: log to stderr.
 *
 * Env (injected by the plugin worker): YAMPI_ALIAS, YAMPI_USER_TOKEN, YAMPI_USER_SECRET_KEY
 */

const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { StdioServerTransport } = require("@modelcontextprotocol/sdk/server/stdio.js");
const { applyToolRisk } = require("@hay/plugin-sdk/tool-risk");
const toolRisk = require("./tool-risk");

const { registerCustomerTools } = require("./tools/customers");
const { registerOrderTools } = require("./tools/orders");
const { registerPaymentTools } = require("./tools/payments");
const { registerCartTools } = require("./tools/carts");
const { registerProductTools } = require("./tools/products");

function createServer() {
  const server = applyToolRisk(new McpServer({ name: "yampi", version: "1.0.0" }), toolRisk);
  registerCustomerTools(server);
  registerOrderTools(server);
  registerPaymentTools(server);
  registerCartTools(server);
  registerProductTools(server);
  return server;
}

async function main() {
  if (
    !process.env.YAMPI_ALIAS ||
    !process.env.YAMPI_USER_TOKEN ||
    !process.env.YAMPI_USER_SECRET_KEY
  ) {
    console.error("ERROR: YAMPI_ALIAS, YAMPI_USER_TOKEN and YAMPI_USER_SECRET_KEY are required");
    process.exit(1);
  }
  await createServer().connect(new StdioServerTransport());
  console.error("[yampi] MCP server started");
}

if (require.main === module) {
  main().catch((err) => {
    console.error("Yampi MCP server failed to start:", err);
    process.exit(1);
  });
}

module.exports = { createServer };
