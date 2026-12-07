/**
 * Boundary test: spawn the real MCP server over stdio and list its tools, the
 * same handshake the plugin worker performs. Pins the tool surface and checks
 * each tool is labelled in en and pt-BR.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { describe, it, expect } from "vitest";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
const { StdioClientTransport } = require("@modelcontextprotocol/sdk/client/stdio.js");

const ALL_TOOLS = [
  "drip_capture_lead",
  "drip_find_subscriber",
  "drip_list_sequences",
  "drip_record_event",
  "drip_save_subscriber",
  "drip_start_sequence",
  "drip_tag_subscriber",
  "drip_unsubscribe",
];
const READS = ["drip_find_subscriber", "drip_list_sequences"];

describe("drip MCP server (stdio)", () => {
  it("serves all eight tools, classified and labelled in en and pt-BR", async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.join(__dirname, "..", "index.js")],
      env: { ...process.env, DRIP_API_TOKEN: "tok", DRIP_ACCOUNT_ID: "9999999" },
      stderr: "pipe",
    });
    const client = new Client({ name: "test", version: "0.0.0" });
    let tools;
    try {
      await client.connect(transport);
      tools = (await client.listTools()).tools;
    } finally {
      await client.close();
    }
    expect(tools.map((t) => t.name).sort()).toEqual(ALL_TOOLS);
    for (const tool of tools) {
      expect(tool.description.length).toBeGreaterThan(20);
      expect(tool.inputSchema.type).toBe("object");
      expect(tool.annotations.readOnlyHint).toBe(READS.includes(tool.name));
    }
    for (const locale of ["en", "pt-BR"]) {
      const messages = require(`../../i18n/${locale}.json`);
      expect(Object.keys(messages.tools).sort()).toEqual(ALL_TOOLS);
      expect(messages.summary.length).toBeLessThanOrEqual(110);
      for (const [name, entry] of Object.entries(messages.tools)) {
        expect(entry.label, `${locale} ${name}`).toBeTruthy();
        expect(entry.description, `${locale} ${name}`).toBeTruthy();
      }
      // vue-i18n compiles these strings: no bare @ { } |
      const strings = [];
      const walk = (node) =>
        typeof node === "string" ? strings.push(node) : Object.values(node).forEach(walk);
      walk(messages);
      expect(strings.filter((s) => /[@{}|]/.test(s))).toEqual([]);
    }
  }, 20000);
});
