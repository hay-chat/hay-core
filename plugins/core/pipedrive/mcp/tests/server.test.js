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
  "pipedrive_add_note",
  "pipedrive_create_lead",
  "pipedrive_find_or_create_deal",
  "pipedrive_get_contact",
  "pipedrive_move_deal_stage",
  "pipedrive_save_contact",
  "pipedrive_schedule_follow_up",
];

describe("pipedrive MCP server (stdio)", () => {
  it("serves exactly the seven tools, classified and labelled in en and pt-BR", async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.join(__dirname, "..", "index.js")],
      env: {
        ...process.env,
        PIPEDRIVE_API_BASE: "https://acme.pipedrive.com",
        PIPEDRIVE_API_TOKEN: "tok",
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
        expect(tool.annotations.readOnlyHint).toBe(tool.name === "pipedrive_get_contact");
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
