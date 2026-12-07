#!/usr/bin/env node
/**
 * Local Node MCP server for RD Station (Marketing and CRM).
 *
 * One tool per support step, not one per endpoint. Only the tools of the
 * products that have credentials are registered.
 *
 * Env (injected by the plugin worker):
 *   RD_MARKETING_ACCESS_TOKEN  RD Station Marketing OAuth access token (optional)
 *   RD_CRM_API_TOKEN           RD Station CRM user token (optional)
 *   RD_CONVERSION_IDENTIFIER   conversion name for leads captured in the chat
 *   RD_CRM_PIPELINE            optional CRM pipeline name for new deals
 */

const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { StdioServerTransport } = require("@modelcontextprotocol/sdk/server/stdio.js");
const { applyToolRisk } = require("@hay/plugin-sdk/tool-risk");
const toolRisk = require("./tool-risk");

const { registerContactTools } = require("./tools/contacts");
const { registerMarketingTools } = require("./tools/marketing");
const { registerCrmTools } = require("./tools/crm");

/** @param {{ marketing: boolean, crm: boolean }} products */
function createServer(products) {
  const server = applyToolRisk(new McpServer({ name: "rd-station", version: "1.0.0" }), toolRisk);
  registerContactTools(server, products);
  if (products.marketing) registerMarketingTools(server);
  if (products.crm) registerCrmTools(server);
  return server;
}

function configuredProducts(env = process.env) {
  return {
    marketing: Boolean((env.RD_MARKETING_ACCESS_TOKEN || "").trim()),
    crm: Boolean((env.RD_CRM_API_TOKEN || "").trim()),
  };
}

async function main() {
  const products = configuredProducts();
  if (!products.marketing && !products.crm) {
    console.error("ERROR: set RD_MARKETING_ACCESS_TOKEN and/or RD_CRM_API_TOKEN");
    process.exit(1);
  }
  await createServer(products).connect(new StdioServerTransport());
  console.error("[rd-station] MCP server started", JSON.stringify(products));
}

if (require.main === module) {
  main().catch((err) => {
    console.error("RD Station MCP server failed to start:", err);
    process.exit(1);
  });
}

module.exports = { createServer, configuredProducts };
