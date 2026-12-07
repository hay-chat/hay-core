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

describe("intelipost MCP server (stdio)", () => {
  it("serves both tools as reads with described schemas", async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.join(__dirname, "..", "index.js")],
      env: { ...process.env, INTELIPOST_API_KEY: "key" },
      stderr: "pipe",
    });
    const client = new Client({ name: "test", version: "0.0.0" });
    try {
      await client.connect(transport);
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual([
        "intelipost_quote_shipping",
        "intelipost_track_shipment",
      ]);
      const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
      for (const tool of tools) {
        expect(tool.description.length).toBeGreaterThan(40);
        expect(tool.annotations.readOnlyHint).toBe(true);
      }
      expect(byName.intelipost_track_shipment.inputSchema.required ?? []).toEqual([]);
      expect(byName.intelipost_quote_shipping.inputSchema.required.sort()).toEqual([
        "destination_cep",
        "items",
      ]);
    } finally {
      await client.close();
    }
  }, 20000);

  it("exits when no API key is set", async () => {
    const { spawnSync } = await import("node:child_process");
    const env = { ...process.env };
    delete env.INTELIPOST_API_KEY;
    const out = spawnSync(process.execPath, [path.join(__dirname, "..", "index.js")], {
      env,
      encoding: "utf8",
    });
    expect(out.status).toBe(1);
    expect(out.stderr).toMatch(/INTELIPOST_API_KEY is required/);
  });
});
