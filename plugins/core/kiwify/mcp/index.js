#!/usr/bin/env node
/**
 * Local Node MCP server for Kiwify (Brazilian checkout for digital products).
 *
 * Exposes the steps of a buyer-support playbook, not one tool per endpoint:
 * find the buyer's purchases, open one sale (payment, access, refund
 * eligibility), check subscription charges and Parcelado plans, list products,
 * refund a sale. Plain CommonJS on native fetch; stdout carries JSON-RPC only,
 * so logs go to stderr.
 *
 * Env (injected by the plugin worker):
 *   KIWIFY_CLIENT_ID, KIWIFY_CLIENT_SECRET  the API key (exchanged for a bearer token)
 *   KIWIFY_ACCOUNT_ID                       sent as x-kiwify-account-id
 */

const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { StdioServerTransport } = require("@modelcontextprotocol/sdk/server/stdio.js");
const { applyToolRisk } = require("@hay/plugin-sdk/tool-risk");
const toolRisk = require("./tool-risk");
const { registerSalesTools } = require("./tools/sales");
const { registerProductTools } = require("./tools/products");

function createServer() {
  const server = applyToolRisk(new McpServer({ name: "kiwify", version: "1.0.0" }), toolRisk);
  registerSalesTools(server);
  registerProductTools(server);
  return server;
}

async function main() {
  const missing = ["KIWIFY_CLIENT_ID", "KIWIFY_CLIENT_SECRET", "KIWIFY_ACCOUNT_ID"].filter(
    (name) => !process.env[name],
  );
  if (missing.length) {
    console.error(`ERROR: ${missing.join(", ")} required`);
    process.exit(1);
  }
  await createServer().connect(new StdioServerTransport());
  console.error("[kiwify] MCP server started");
}

if (require.main === module) {
  main().catch((err) => {
    console.error("Kiwify MCP server failed to start:", err);
    process.exit(1);
  });
}

module.exports = { createServer };
