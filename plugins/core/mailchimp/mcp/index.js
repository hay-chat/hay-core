#!/usr/bin/env node
/**
 * Local Node MCP server for Mailchimp (Marketing API v3).
 *
 * Exposes the steps of a newsletter / email-preferences playbook, not one tool
 * per endpoint: each tool resolves the audience and contact from what the
 * customer said, runs the requests it needs in order, enforces the rules
 * (double opt-in, never re-subscribe an opt-out, own contact only) and answers
 * with a relayable summary. See .claude/skills/build-plugin/reference/tool-design.md.
 *
 * Env (injected by the plugin worker):
 *   MAILCHIMP_ACCESS_TOKEN      OAuth access token or API key
 *   MAILCHIMP_DC                data center, e.g. "us6"
 *   MAILCHIMP_DEFAULT_AUDIENCE  optional audience name or id writes default to
 */

const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { StdioServerTransport } = require("@modelcontextprotocol/sdk/server/stdio.js");
const { applyToolRisk } = require("@hay/plugin-sdk/tool-risk");
const toolRisk = require("./tool-risk");

const { registerAudienceTools } = require("./tools/audiences");
const { registerContactTools } = require("./tools/contacts");

function createServer() {
  const server = applyToolRisk(new McpServer({ name: "mailchimp", version: "1.0.0" }), toolRisk);
  registerAudienceTools(server);
  registerContactTools(server);
  return server;
}

async function main() {
  if (!process.env.MAILCHIMP_ACCESS_TOKEN || !process.env.MAILCHIMP_DC) {
    console.error("ERROR: MAILCHIMP_ACCESS_TOKEN and MAILCHIMP_DC are required");
    process.exit(1);
  }
  await createServer().connect(new StdioServerTransport());
  console.error("[mailchimp] MCP server started");
}

if (require.main === module) {
  main().catch((err) => {
    console.error("Mailchimp MCP server failed to start:", err);
    process.exit(1);
  });
}

module.exports = { createServer };
