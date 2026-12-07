#!/usr/bin/env node
/**
 * Local Node MCP server for Brevo (API v3).
 *
 * Exposes the steps of a support playbook, not one tool per endpoint: each
 * tool finds the customer's contact by the email core verified, resolves lists,
 * attributes, pipelines and stages from their names, runs the requests it needs
 * in order and answers with a relayable summary. See
 * .claude/skills/build-plugin/reference/tool-design.md.
 *
 * Env (injected by the plugin worker):
 *   BREVO_API_KEY  the account's v3 API key (Settings → SMTP & API → API keys)
 */

const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { StdioServerTransport } = require("@modelcontextprotocol/sdk/server/stdio.js");
const { applyToolRisk } = require("@hay/plugin-sdk/tool-risk");
const toolRisk = require("./tool-risk");

const { registerContactTools } = require("./tools/contacts");
const { registerListTools } = require("./tools/lists");
const { registerCrmTools } = require("./tools/crm");

function createServer() {
  const server = applyToolRisk(new McpServer({ name: "brevo", version: "1.0.0" }), toolRisk);
  registerContactTools(server);
  registerListTools(server);
  registerCrmTools(server);
  return server;
}

async function main() {
  if (!process.env.BREVO_API_KEY) {
    console.error("ERROR: BREVO_API_KEY is required");
    process.exit(1);
  }
  await createServer().connect(new StdioServerTransport());
  console.error("[brevo] MCP server started");
}

if (require.main === module) {
  main().catch((err) => {
    console.error("Brevo MCP server failed to start:", err);
    process.exit(1);
  });
}

module.exports = { createServer };
