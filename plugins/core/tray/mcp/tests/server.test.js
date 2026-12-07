/**
 * Boundary test: spawn the real MCP server over stdio and list its tools, the
 * same handshake the plugin worker performs. Pins the exact tool surface, the
 * read/write annotations core caches and the i18n labels for every tool.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { describe, it, expect } from "vitest";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
const { StdioClientTransport } = require("@modelcontextprotocol/sdk/client/stdio.js");
const toolRisk = require("../tool-risk");

const EXPECTED_TOOLS = [
  "tray_add_order_note",
  "tray_cancel_order",
  "tray_find_customer",
  "tray_get_order",
  "tray_get_order_tracking",
  "tray_get_product",
  "tray_list_customer_orders",
  "tray_search_products",
  "tray_update_order_status",
];

describe("tray MCP server (stdio)", () => {
  it("serves exactly the tool set with read/write annotations", async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.join(__dirname, "..", "index.js")],
      env: {
        ...process.env,
        TRAY_API_ADDRESS: "https://loja.test/web_api",
        TRAY_ACCESS_TOKEN: "tok",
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
        expect(tool.annotations.readOnlyHint).toBe(toolRisk.read.includes(tool.name));
        expect(tool._meta?.["chat.hay/category"]).toBe(toolRisk.write[tool.name]);
      }
    } finally {
      await client.close();
    }
  }, 20000);
});

describe("i18n", () => {
  it("labels exactly the served tools in en and pt-BR", () => {
    const dir = path.join(__dirname, "..", "..", "i18n");
    for (const file of ["en.json", "pt-BR.json"]) {
      const locale = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));
      expect(Object.keys(locale.tools).sort()).toEqual(EXPECTED_TOOLS);
      for (const name of EXPECTED_TOOLS) {
        expect(locale.tools[name].label).toBeTruthy();
        expect(locale.tools[name].description).toBeTruthy();
      }
    }
  });
});
