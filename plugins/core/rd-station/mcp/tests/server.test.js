/**
 * Boundary test: spawn the real MCP server over stdio and list its tools, the
 * same handshake the plugin worker performs. Pins the tool surface per product.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { describe, it, expect } from "vitest";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
const { StdioClientTransport } = require("@modelcontextprotocol/sdk/client/stdio.js");

const MARKETING_TOOLS = ["rdstation_record_conversion", "rdstation_save_contact", "rdstation_tag_contact"];
const CRM_TOOLS = ["rdstation_crm_add_note", "rdstation_crm_create_deal", "rdstation_crm_create_task"];
const ALL_TOOLS = ["rdstation_find_contact", ...MARKETING_TOOLS, ...CRM_TOOLS].sort();

async function listTools(env) {
  const base = { ...process.env };
  delete base.RD_MARKETING_ACCESS_TOKEN;
  delete base.RD_CRM_API_TOKEN;
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(__dirname, "..", "index.js")],
    env: { ...base, ...env },
    stderr: "pipe",
  });
  const client = new Client({ name: "test", version: "0.0.0" });
  try {
    await client.connect(transport);
    return (await client.listTools()).tools;
  } finally {
    await client.close();
  }
}

describe("rd-station MCP server (stdio)", () => {
  it("serves all seven tools with both products, each labelled in en and pt-BR", async () => {
    const tools = await listTools({ RD_MARKETING_ACCESS_TOKEN: "mkt", RD_CRM_API_TOKEN: "crm" });
    expect(tools.map((t) => t.name).sort()).toEqual(ALL_TOOLS);
    for (const tool of tools) {
      expect(tool.description.length).toBeGreaterThan(20);
      expect(tool.inputSchema.type).toBe("object");
      expect(tool.annotations.readOnlyHint).toBe(tool.name === "rdstation_find_contact");
    }
    for (const locale of ["en", "pt-BR"]) {
      const messages = require(`../../i18n/${locale}.json`);
      expect(Object.keys(messages.tools).sort()).toEqual(ALL_TOOLS);
    }
  }, 20000);

  it("serves only the connected product's tools", async () => {
    const marketing = await listTools({ RD_MARKETING_ACCESS_TOKEN: "mkt" });
    expect(marketing.map((t) => t.name).sort()).toEqual(["rdstation_find_contact", ...MARKETING_TOOLS].sort());
    const crm = await listTools({ RD_CRM_API_TOKEN: "crm" });
    expect(crm.map((t) => t.name).sort()).toEqual(["rdstation_find_contact", ...CRM_TOOLS].sort());
  }, 20000);
});
