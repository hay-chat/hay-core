#!/usr/bin/env node
/**
 * Local Node MCP server for Help Scout.
 *
 * Help-desk playbook steps over the Help Scout Inbox API 2.0 (and, with a Docs
 * API key, Docs search): one tool per support step, not one per endpoint.
 *
 * Env (injected by the plugin worker):
 *   HELPSCOUT_ACCESS_TOKEN     OAuth access token (Connect with Help Scout), or
 *   HELPSCOUT_APP_ID + HELPSCOUT_APP_SECRET   the merchant's own app (client credentials)
 *   HELPSCOUT_DEFAULT_MAILBOX  optional inbox name or id for hand-offs
 *   HELPSCOUT_DOCS_API_KEY     optional; enables helpscout_search_docs
 *   HELPSCOUT_DOCS_SITE_ID     optional; limits Docs search to one site
 */

const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { StdioServerTransport } = require("@modelcontextprotocol/sdk/server/stdio.js");
const { applyToolRisk } = require("@hay/plugin-sdk/tool-risk");
const toolRisk = require("./tool-risk");

const { registerCustomerTools } = require("./tools/customers");
const { registerConversationTools } = require("./tools/conversations");
const { registerMailboxTools } = require("./tools/mailboxes");
const { registerDocsTools } = require("./tools/docs");

function createServer(env = process.env) {
  const server = applyToolRisk(new McpServer({ name: "help-scout", version: "1.0.0" }), toolRisk);
  registerCustomerTools(server);
  registerConversationTools(server);
  registerMailboxTools(server);
  // Docs search uses a separate, optional API key.
  if ((env.HELPSCOUT_DOCS_API_KEY || "").trim()) registerDocsTools(server);
  return server;
}

async function main() {
  const hasToken = Boolean((process.env.HELPSCOUT_ACCESS_TOKEN || "").trim());
  const hasApp = Boolean(
    (process.env.HELPSCOUT_APP_ID || "").trim() && (process.env.HELPSCOUT_APP_SECRET || "").trim(),
  );
  if (!hasToken && !hasApp) {
    console.error(
      "ERROR: HELPSCOUT_ACCESS_TOKEN, or HELPSCOUT_APP_ID and HELPSCOUT_APP_SECRET, are required",
    );
    process.exit(1);
  }
  await createServer().connect(new StdioServerTransport());
  console.error("[help-scout] MCP server started");
}

if (require.main === module) {
  main().catch((err) => {
    console.error("Help Scout MCP server failed to start:", err);
    process.exit(1);
  });
}

module.exports = { createServer };
