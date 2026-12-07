#!/usr/bin/env node
/**
 * Local Node MCP server for Google Calendar booking (Calendar API v3).
 *
 * Exposes the steps of a scheduling playbook, with the same tool names as the
 * Cal.com plugin so playbooks port: list what can be booked, find free slots,
 * book, look up, move and cancel the customer's appointments. Business rules
 * (working hours, slot length, buffer, notice, booking window) and privacy
 * (only this plugin's events, only the verified customer's) are enforced here.
 *
 * Env (set by the plugin worker): GOOGLE_CALENDAR_ACCESS_TOKEN plus the
 * GOOGLE_CALENDAR_* booking settings listed in lib/settings.js.
 */

const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { StdioServerTransport } = require("@modelcontextprotocol/sdk/server/stdio.js");
const { applyToolRisk } = require("@hay/plugin-sdk/tool-risk");
const toolRisk = require("./tool-risk");
const { registerAvailabilityTools } = require("./tools/availability");
const { registerBookingTools } = require("./tools/bookings");

function createServer() {
  const server = applyToolRisk(
    new McpServer({ name: "google-calendar", version: "1.0.0" }),
    toolRisk,
  );
  registerAvailabilityTools(server);
  registerBookingTools(server);
  return server;
}

async function main() {
  if (!process.env.GOOGLE_CALENDAR_ACCESS_TOKEN) {
    console.error("ERROR: GOOGLE_CALENDAR_ACCESS_TOKEN is required");
    process.exit(1);
  }
  await createServer().connect(new StdioServerTransport());
  console.error("[google-calendar] MCP server started");
}

if (require.main === module) {
  main().catch((err) => {
    console.error("Google Calendar MCP server failed to start:", err);
    process.exit(1);
  });
}

module.exports = { createServer };
