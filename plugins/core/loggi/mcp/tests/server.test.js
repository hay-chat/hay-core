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

const ENV = { LOGGI_CLIENT_ID: "id", LOGGI_CLIENT_SECRET: "secret", LOGGI_INTEGRATION_CODE: "123" };

describe("loggi MCP server (stdio)", () => {
  it("serves the two tools as reads with described schemas", async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.join(__dirname, "..", "index.js")],
      env: { ...process.env, ...ENV },
      stderr: "pipe",
    });
    const client = new Client({ name: "test", version: "0.0.0" });
    try {
      await client.connect(transport);
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual([
        "loggi_quote_shipping",
        "loggi_track_package",
      ]);
      const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
      for (const tool of tools) {
        expect(tool.description.length).toBeGreaterThan(40);
        expect(tool.annotations.readOnlyHint).toBe(true);
      }
      expect(byName.loggi_track_package.inputSchema.required).toEqual(["tracking_code"]);
      expect(byName.loggi_quote_shipping.inputSchema.required.sort()).toEqual([
        "destination_cep",
        "destination_city",
        "destination_state",
        "destination_street",
        "goods_value",
        "height_cm",
        "length_cm",
        "weight_kg",
        "width_cm",
      ]);
    } finally {
      await client.close();
    }
  }, 20000);

  it("exits when a credential is missing, without printing any value", async () => {
    const { spawnSync } = await import("node:child_process");
    const env = { ...process.env, ...ENV };
    delete env.LOGGI_INTEGRATION_CODE;
    const out = spawnSync(process.execPath, [path.join(__dirname, "..", "index.js")], {
      env,
      encoding: "utf8",
    });
    expect(out.status).toBe(1);
    expect(out.stderr).toMatch(/LOGGI_INTEGRATION_CODE required/);
    expect(out.stderr).not.toContain("secret");
  });
});
