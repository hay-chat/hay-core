/**
 * Boundary test: spawn the real MCP server over stdio and list its tools, the
 * same handshake the plugin worker performs. Pins the tool surface and checks
 * every tool is labelled in en and pt-BR.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { describe, it, expect } from "vitest";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
const { StdioClientTransport } = require("@modelcontextprotocol/sdk/client/stdio.js");

const TOOLS = [
  "mailchimp_get_contact_activity",
  "mailchimp_get_subscriber",
  "mailchimp_list_audiences",
  "mailchimp_subscribe_contact",
  "mailchimp_unsubscribe_contact",
  "mailchimp_update_tags",
];
const READS = [
  "mailchimp_get_contact_activity",
  "mailchimp_get_subscriber",
  "mailchimp_list_audiences",
];

describe("mailchimp MCP server (stdio)", () => {
  it("serves the six tools with risk annotations, each labelled in en and pt-BR", async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.join(__dirname, "..", "index.js")],
      env: { ...process.env, MAILCHIMP_ACCESS_TOKEN: "tok", MAILCHIMP_DC: "us6" },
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
    expect(tools.map((t) => t.name).sort()).toEqual(TOOLS);
    for (const tool of tools) {
      expect(tool.description.length).toBeGreaterThan(20);
      expect(tool.annotations.readOnlyHint).toBe(READS.includes(tool.name));
    }
    for (const locale of ["en", "pt-BR"]) {
      const messages = require(`../../i18n/${locale}.json`);
      expect(Object.keys(messages.tools).sort()).toEqual(TOOLS);
      expect(messages.summary.length).toBeLessThanOrEqual(110);
      for (const name of TOOLS) {
        expect(messages.tools[name].label).toBeTruthy();
        expect(messages.tools[name].description).toBeTruthy();
      }
    }
  });
});
