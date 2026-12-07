#!/usr/bin/env node
/**
 * Local Node MCP server for VTEX.
 *
 * Exposes the support actions a customer-facing agent needs, not one tool per
 * VTEX endpoint: find a customer and their orders (email or CPF/CNPJ), open an
 * order with its invoices and tracking, start a cancellation (refused once the
 * order is invoiced), log a note on the order, and answer product and stock
 * questions.
 *
 * Env (injected by the plugin worker):
 *   VTEX_BASE_URL    https://{account}.vtexcommercestable.com.br (or .myvtex.com)
 *   VTEX_APP_KEY, VTEX_APP_TOKEN
 *   STALE_TRACKING_DOMESTIC_DAYS, STALE_TRACKING_INTERNATIONAL_DAYS (optional)
 */

const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { StdioServerTransport } = require("@modelcontextprotocol/sdk/server/stdio.js");
const { applyToolRisk } = require("@hay/plugin-sdk/tool-risk");
const toolRisk = require("./tool-risk");

const { registerCustomerTools } = require("./tools/customers");
const { registerOrderTools } = require("./tools/orders");
const { registerProductTools } = require("./tools/products");

function createServer() {
  const server = applyToolRisk(new McpServer({ name: "vtex", version: "1.0.0" }), toolRisk);
  registerCustomerTools(server);
  registerOrderTools(server);
  registerProductTools(server);
  return server;
}

async function main() {
  const missing = ["VTEX_BASE_URL", "VTEX_APP_KEY", "VTEX_APP_TOKEN"].filter(
    (name) => !process.env[name],
  );
  if (missing.length) {
    console.error(`ERROR: missing environment variables: ${missing.join(", ")}`);
    process.exit(1);
  }
  await createServer().connect(new StdioServerTransport());
  console.error("[vtex] MCP server started");
}

if (require.main === module) {
  main().catch((err) => {
    console.error("VTEX MCP server failed to start:", err);
    process.exit(1);
  });
}

module.exports = { createServer };
