#!/usr/bin/env node
/**
 * Local Node MCP server for Calendly.
 *
 * Exposes the steps of a scheduling playbook, not one tool per Calendly
 * endpoint: each tool resolves the event type from what the customer said,
 * runs the requests it needs in order, enforces the rules (slot still open,
 * meeting is theirs, not a group meeting) and answers with a relayable
 * summary. Tool names follow the Cal.com plugin so playbooks port between the
 * two. See .claude/skills/build-plugin/reference/tool-design.md.
 *
 * Env (injected by the plugin worker):
 *   CALENDLY_ACCESS_TOKEN  OAuth access token or personal access token
 */

const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { StdioServerTransport } = require("@modelcontextprotocol/sdk/server/stdio.js");
const { applyToolRisk } = require("@hay/plugin-sdk/tool-risk");
const toolRisk = require("./tool-risk");

const { registerSchedulingTools } = require("./tools/scheduling");
const { registerBookingTools } = require("./tools/bookings");

function createServer() {
  const server = applyToolRisk(new McpServer({ name: "calendly", version: "1.0.0" }), toolRisk);
  registerSchedulingTools(server);
  registerBookingTools(server);
  return server;
}

async function main() {
  if (!process.env.CALENDLY_ACCESS_TOKEN) {
    console.error("ERROR: CALENDLY_ACCESS_TOKEN is required");
    process.exit(1);
  }
  await createServer().connect(new StdioServerTransport());
  console.error("[calendly] MCP server started");
}

if (require.main === module) {
  main().catch((err) => {
    console.error("Calendly MCP server failed to start:", err);
    process.exit(1);
  });
}

module.exports = { createServer };
