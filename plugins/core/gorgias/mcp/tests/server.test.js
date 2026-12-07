/**
 * Boundary test: spawn the real MCP server over stdio and list its tools, the
 * same handshake the plugin worker performs. Pins the exact tool surface, the
 * risk annotations on the wire, and the en/pt-BR labels.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { describe, it, expect } from "vitest";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
const { StdioClientTransport } = require("@modelcontextprotocol/sdk/client/stdio.js");
const { CATEGORY_META_KEY, CUSTOMER_DATA_META_KEY } = require("@hay/plugin-sdk/tool-risk");
const toolRisk = require("../tool-risk");

const EXPECTED_TOOLS = [
  "gorgias_add_note",
  "gorgias_assign_ticket",
  "gorgias_create_ticket",
  "gorgias_find_customer",
  "gorgias_get_ticket",
  "gorgias_list_teams_and_agents",
  "gorgias_reply_to_ticket",
  "gorgias_set_ticket_status",
  "gorgias_tag_ticket",
];

describe("gorgias MCP server (stdio)", () => {
  it("serves exactly the support tools, classified and labelled in en and pt-BR", async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.join(__dirname, "..", "index.js")],
      env: { ...process.env, GORGIAS_SUBDOMAIN: "acme", GORGIAS_AUTHORIZATION: "Basic dGVzdA==" },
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
        if (toolRisk.read.includes(tool.name)) {
          expect(tool.annotations.readOnlyHint).toBe(true);
        } else {
          expect(tool.annotations.readOnlyHint).toBe(false);
          expect(tool._meta[CATEGORY_META_KEY]).toBe(toolRisk.write[tool.name]);
        }
        expect(Boolean(tool._meta?.[CUSTOMER_DATA_META_KEY])).toBe(
          toolRisk.customerData.includes(tool.name),
        );
      }
      for (const locale of ["en", "pt-BR"]) {
        const messages = require(`../../i18n/${locale}.json`);
        expect(Object.keys(messages.tools).sort()).toEqual(EXPECTED_TOOLS);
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
