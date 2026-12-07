/**
 * Boundary test: spawn the real MCP server over stdio and list its tools, the
 * same handshake the plugin worker performs. Pins the exact tool surface, the
 * read/write annotations and risk categories core caches, and the i18n labels.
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
  "yampi_add_order_note",
  "yampi_cancel_order",
  "yampi_check_stock",
  "yampi_find_abandoned_carts",
  "yampi_find_customer",
  "yampi_get_order",
  "yampi_get_order_tracking",
  "yampi_get_payment_instructions",
  "yampi_list_customer_orders",
  "yampi_refund_card_payment",
  "yampi_search_products",
  "yampi_update_shipping_address",
];

describe("yampi MCP server (stdio)", () => {
  it("serves exactly the tool set with read/write annotations and risk categories", async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.join(__dirname, "..", "index.js")],
      env: {
        ...process.env,
        YAMPI_ALIAS: "loja-teste",
        YAMPI_USER_TOKEN: "tok",
        YAMPI_USER_SECRET_KEY: "secret",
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
        const isWrite = tool.name in toolRisk.write;
        expect(tool.annotations.readOnlyHint).toBe(!isWrite);
        expect(tool._meta?.["chat.hay/category"]).toBe(toolRisk.write[tool.name]);
      }
    } finally {
      await client.close();
    }
  }, 20000);
});

describe("i18n", () => {
  it("labels exactly the served tools and every config field in en and pt-BR", () => {
    const dir = path.join(__dirname, "..", "..", "i18n");
    expect(fs.readdirSync(dir).sort()).toEqual(["en.json", "pt-BR.json"]);
    for (const file of ["en.json", "pt-BR.json"]) {
      const locale = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));
      expect(Object.keys(locale.tools).sort()).toEqual(EXPECTED_TOOLS);
      for (const tool of Object.values(locale.tools)) {
        expect(tool.label).toBeTruthy();
        expect(tool.description).toBeTruthy();
      }
      expect(Object.keys(locale.config).sort()).toEqual([
        "storeAlias",
        "userSecretKey",
        "userToken",
      ]);
    }
  });
});
