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
  "loja_integrada_cancel_order",
  "loja_integrada_find_customer",
  "loja_integrada_get_order",
  "loja_integrada_get_order_tracking",
  "loja_integrada_get_product",
  "loja_integrada_list_customer_orders",
  "loja_integrada_request_cancellation",
  "loja_integrada_search_products",
];

describe("loja-integrada MCP server (stdio)", () => {
  it("serves exactly the semantic tool set, each classified", async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.join(__dirname, "..", "index.js")],
      env: { ...process.env, LOJA_INTEGRADA_API_KEY: "k", LOJA_INTEGRADA_APP_KEY: "a" },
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
        expect(typeof tool.annotations?.readOnlyHint).toBe("boolean");
      }
    } finally {
      await client.close();
    }
  }, 20000);
});
