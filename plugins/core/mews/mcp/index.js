#!/usr/bin/env node
/**
 * Local Node MCP server for Mews (hotel PMS, Connector API).
 *
 * Exposes the steps a hotel's guest-support agent needs, not one tool per operation:
 * find a reservation (gated on the guest's last name / email / phone), list a verified
 * guest's stays, property facts, availability with prices, a task for the hotel team and
 * a booking request that the hotel confirms.
 *
 * Plain CommonJS on native fetch, spawned over stdio by src/index.ts.
 * stdout carries JSON-RPC only: log to stderr, and never log a request body (it holds the tokens).
 *
 * Env (injected by the plugin worker):
 *   MEWS_CLIENT_TOKEN   the integration's ClientToken
 *   MEWS_ACCESS_TOKEN   the property's AccessToken
 *   MEWS_CLIENT_NAME    the Client value sent with every request
 *   MEWS_API_BASE       https://api.mews.com or https://api.mews-demo.com
 *   MEWS_SERVICE_NAME   optional: the bookable service guests stay in
 */

const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { StdioServerTransport } = require("@modelcontextprotocol/sdk/server/stdio.js");
const { applyToolRisk } = require("@hay/plugin-sdk/tool-risk");
const toolRisk = require("./tool-risk");

const { registerReservationTools } = require("./tools/reservations");
const { registerPropertyTools } = require("./tools/property");
const { registerRequestTools } = require("./tools/requests");

function createServer() {
  const server = applyToolRisk(new McpServer({ name: "mews", version: "1.0.0" }), toolRisk);
  registerReservationTools(server);
  registerPropertyTools(server);
  registerRequestTools(server);
  return server;
}

async function main() {
  if (!process.env.MEWS_CLIENT_TOKEN || !process.env.MEWS_ACCESS_TOKEN || !process.env.MEWS_CLIENT_NAME) {
    console.error("ERROR: MEWS_CLIENT_TOKEN, MEWS_ACCESS_TOKEN and MEWS_CLIENT_NAME are required");
    process.exit(1);
  }
  await createServer().connect(new StdioServerTransport());
  console.error("[mews] MCP server started");
}

if (require.main === module) {
  main().catch((err) => {
    console.error("Mews MCP server failed to start:", err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}

module.exports = { createServer };
