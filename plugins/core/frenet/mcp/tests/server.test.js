/**
 * Boundary test: spawn the real MCP server over stdio and list its tools, the
 * same handshake the plugin worker performs.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { describe, it, expect } from "vitest";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
const { StdioClientTransport } = require("@modelcontextprotocol/sdk/client/stdio.js");

describe("frenet MCP server (stdio)", () => {
  it("serves the four tools as reads with described schemas", async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.join(__dirname, "..", "index.js")],
      env: { ...process.env, FRENET_TOKEN: "tok" },
      stderr: "pipe",
    });
    const client = new Client({ name: "test", version: "0.0.0" });
    try {
      await client.connect(transport);
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual([
        "frenet_list_carriers",
        "frenet_lookup_cep",
        "frenet_quote_shipping",
        "frenet_track_shipment",
      ]);
      const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
      for (const tool of tools) {
        expect(tool.description.length).toBeGreaterThan(40);
        expect(tool.annotations.readOnlyHint).toBe(true);
      }
      expect(byName.frenet_track_shipment.inputSchema.required).toEqual(["tracking_code"]);
      expect(byName.frenet_quote_shipping.inputSchema.required.sort()).toEqual([
        "destination_cep",
        "items",
        "order_value",
      ]);
      expect(byName.frenet_lookup_cep.inputSchema.properties.cep.description).toContain(
        "01310-100",
      );
    } finally {
      await client.close();
    }
  }, 20000);

  it("exits when no token is set", async () => {
    const { spawnSync } = await import("node:child_process");
    const env = { ...process.env };
    delete env.FRENET_TOKEN;
    const out = spawnSync(process.execPath, [path.join(__dirname, "..", "index.js")], {
      env,
      encoding: "utf8",
    });
    expect(out.status).toBe(1);
    expect(out.stderr).toMatch(/FRENET_TOKEN is required/);
  });
});
