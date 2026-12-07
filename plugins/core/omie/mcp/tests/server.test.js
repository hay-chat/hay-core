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
  "omie_find_customer",
  "omie_get_invoice",
  "omie_get_order",
  "omie_list_customer_orders",
  "omie_list_receivables",
  "omie_search_products",
];
const CUSTOMER_DATA = ["omie_find_customer", "omie_list_customer_orders", "omie_list_receivables"];

describe("omie MCP server (stdio)", () => {
  it("serves exactly its six read tools, each labelled in en and pt-BR", async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.join(__dirname, "..", "index.js")],
      env: { ...process.env, OMIE_APP_KEY: "key", OMIE_APP_SECRET: "secret" },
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
        expect(tool.annotations.readOnlyHint).toBe(true);
        expect(Boolean(tool._meta?.["chat.hay/customerData"])).toBe(CUSTOMER_DATA.includes(tool.name));
      }
      for (const locale of ["en", "pt-BR"]) {
        const messages = require(`../../i18n/${locale}.json`);
        expect(Object.keys(messages.tools).sort()).toEqual(EXPECTED_TOOLS);
        expect(messages.summary.length).toBeLessThanOrEqual(110);
        for (const name of EXPECTED_TOOLS) {
          expect(messages.tools[name].label).toBeTruthy();
          expect(messages.tools[name].description).toBeTruthy();
        }
      }
    } finally {
      await client.close();
    }
  }, 20000);
});
