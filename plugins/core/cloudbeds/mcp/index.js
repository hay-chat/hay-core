#!/usr/bin/env node
/**
 * Local Node MCP server for Cloudbeds (hotel property management).
 *
 * Six tools, one per guest-support step (answer questions about the hotel,
 * quote rooms for dates, open the guest's reservation, pass on a request,
 * change the dates, cancel), not one per Cloudbeds endpoint.
 *
 * Env (injected by the plugin worker):
 *   CLOUDBEDS_ACCESS_TOKEN  OAuth access token or property API key (cbat_…), sent as Bearer
 *   CLOUDBEDS_PROPERTY_ID   optional; required when the connection covers several properties
 */

const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { StdioServerTransport } = require("@modelcontextprotocol/sdk/server/stdio.js");
const { applyToolRisk } = require("@hay/plugin-sdk/tool-risk");
const toolRisk = require("./tool-risk");

const { registerPropertyTools } = require("./tools/property");
const { registerAvailabilityTools } = require("./tools/availability");
const { registerReservationTools } = require("./tools/reservations");

function createServer() {
  const server = applyToolRisk(new McpServer({ name: "cloudbeds", version: "1.0.0" }), toolRisk);
  registerPropertyTools(server);
  registerAvailabilityTools(server);
  registerReservationTools(server);
  return server;
}

async function main() {
  if (!process.env.CLOUDBEDS_ACCESS_TOKEN) {
    console.error("ERROR: CLOUDBEDS_ACCESS_TOKEN is required");
    process.exit(1);
  }
  await createServer().connect(new StdioServerTransport());
  console.error("[cloudbeds] MCP server started");
}

if (require.main === module) {
  main().catch((err) => {
    console.error("Cloudbeds MCP server failed to start:", err);
    process.exit(1);
  });
}

module.exports = { createServer };
