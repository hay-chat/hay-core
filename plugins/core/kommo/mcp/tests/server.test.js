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
const toolRisk = require("../tool-risk");

const EXPECTED_TOOLS = [
  "kommo_add_note",
  "kommo_create_lead",
  "kommo_create_task",
  "kommo_find_contact",
  "kommo_get_contact",
  "kommo_list_pipelines",
  "kommo_move_lead_stage",
];

describe("kommo MCP server (stdio)", () => {
  it("serves exactly the seven tools, classified and labelled in en and pt-BR", async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.join(__dirname, "..", "index.js")],
      env: {
        ...process.env,
        KOMMO_API_BASE: "https://acme.kommo.com",
        KOMMO_ACCESS_TOKEN: "tok",
      },
      stderr: "pipe",
    });
    const client = new Client({ name: "test", version: "0.0.0" });
    try {
      await client.connect(transport);
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual(EXPECTED_TOOLS);
      for (const tool of tools) {
        expect(tool.description.length).toBeGreaterThan(40);
        expect(tool.inputSchema.type).toBe("object");
        expect(tool.annotations.readOnlyHint).toBe(toolRisk.read.includes(tool.name));
      }
      for (const locale of ["en", "pt-BR"]) {
        const messages = require(`../../i18n/${locale}.json`);
        expect(messages.summary.length).toBeLessThanOrEqual(110);
        expect(Object.keys(messages.tools).sort()).toEqual(EXPECTED_TOOLS);
        for (const name of EXPECTED_TOOLS) {
          expect(messages.tools[name].label).toBeTruthy();
          expect(messages.tools[name].description).toBeTruthy();
        }
        for (const field of ["subdomain", "accessToken"]) {
          expect(messages.config[field].label).toBeTruthy();
          expect(messages.config[field].description).toBeTruthy();
        }
      }
    } finally {
      await client.close();
    }
  }, 20000);
});
