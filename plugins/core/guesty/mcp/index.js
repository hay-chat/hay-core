#!/usr/bin/env node
/**
 * Local Node MCP server for Guesty (property management for short-term rentals).
 *
 * Exposes the steps of a guest-support playbook, not one tool per endpoint:
 * find the guest's reservation, share check-in details with that guest,
 * answer questions about a property, check availability and price, note the
 * reservation, hand off to the team and report a problem at the property.
 * Plain CommonJS on native fetch; stdout carries JSON-RPC only, so logs go
 * to stderr.
 *
 * Env (injected by the plugin worker):
 *   GUESTY_ACCESS_TOKEN, GUESTY_TOKEN_EXPIRES_AT  the token the worker keeps in plugin state
 *   GUESTY_CLIENT_ID, GUESTY_CLIENT_SECRET        to renew it if this process outlives it
 *   GUESTY_CHECKIN_DAYS_BEFORE                    how early check-in details are shared
 */

const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { StdioServerTransport } = require("@modelcontextprotocol/sdk/server/stdio.js");
const { applyToolRisk } = require("@hay/plugin-sdk/tool-risk");
const toolRisk = require("./tool-risk");
const { registerReservationTools } = require("./tools/reservations");
const { registerListingTools } = require("./tools/listings");

function createServer() {
  const server = applyToolRisk(new McpServer({ name: "guesty", version: "1.0.0" }), toolRisk);
  registerReservationTools(server);
  registerListingTools(server);
  return server;
}

async function main() {
  if (!process.env.GUESTY_ACCESS_TOKEN && !(process.env.GUESTY_CLIENT_ID && process.env.GUESTY_CLIENT_SECRET)) {
    console.error("ERROR: GUESTY_ACCESS_TOKEN (or GUESTY_CLIENT_ID and GUESTY_CLIENT_SECRET) required");
    process.exit(1);
  }
  await createServer().connect(new StdioServerTransport());
  console.error("[guesty] MCP server started");
}

if (require.main === module) {
  main().catch((err) => {
    console.error("Guesty MCP server failed to start:", err);
    process.exit(1);
  });
}

module.exports = { createServer };
