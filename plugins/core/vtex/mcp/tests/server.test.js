/**
 * Boundary test: spawn the real MCP server over stdio and list its tools, the
 * same handshake the plugin worker performs. Pins the exact tool surface.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { describe, it, expect } from "vitest";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
const { StdioClientTransport } = require("@modelcontextprotocol/sdk/client/stdio.js");

const EXPECTED_TOOLS = [
  "vtex_add_order_note",
  "vtex_cancel_order",
  "vtex_check_inventory",
  "vtex_find_customer",
  "vtex_get_order",
  "vtex_get_order_tracking",
  "vtex_list_customer_orders",
  "vtex_search_products",
];

describe("vtex MCP server (stdio)", () => {
  it("serves exactly the semantic tool set", async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.join(__dirname, "..", "index.js")],
      env: {
        ...process.env,
        VTEX_BASE_URL: "https://mystore.vtexcommercestable.com.br",
        VTEX_APP_KEY: "key",
        VTEX_APP_TOKEN: "tok",
      },
      stderr: "pipe",
    });
    const client = new Client({ name: "test", version: "0.0.0" });
    try {
      await client.connect(transport);
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual(EXPECTED_TOOLS);
      for (const tool of tools) {
        expect(tool.description.length).toBeGreaterThan(20);
        expect(tool.inputSchema.type).toBe("object");
      }
    } finally {
      await client.close();
    }
  }, 20000);
});
