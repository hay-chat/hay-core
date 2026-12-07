/**
 * Boundary test: spawn the real MCP server over stdio and list its tools, the
 * same handshake the plugin worker performs. Pins the exact tool surface, with
 * and without the optional Docs API key.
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

const INBOX_TOOLS = [
  "helpscout_add_note",
  "helpscout_assign_conversation",
  "helpscout_create_conversation",
  "helpscout_find_customer",
  "helpscout_get_conversation",
  "helpscout_list_mailboxes",
  "helpscout_reply_to_customer",
  "helpscout_set_conversation_status",
  "helpscout_tag_conversation",
];
const ALL_TOOLS = [...INBOX_TOOLS, "helpscout_search_docs"].sort();

async function listTools(env) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(__dirname, "..", "index.js")],
    env: { PATH: process.env.PATH, ...env },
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

describe("help-scout MCP server (stdio)", () => {
  it("serves every tool with risk annotations and en + pt-BR labels when Docs is set up", async () => {
    const tools = await listTools({
      HELPSCOUT_ACCESS_TOKEN: "tok",
      HELPSCOUT_DOCS_API_KEY: "docs-key",
    });
    expect(tools.map((t) => t.name).sort()).toEqual(ALL_TOOLS);
    for (const tool of tools) {
      expect(tool.description.length).toBeGreaterThan(20);
      expect(tool.inputSchema.type).toBe("object");
      expect(tool.annotations.readOnlyHint).toBe(toolRisk.read.includes(tool.name));
    }
    for (const locale of ["en", "pt-BR"]) {
      const messages = require(`../../i18n/${locale}.json`);
      expect(Object.keys(messages.tools).sort()).toEqual(ALL_TOOLS);
    }
  }, 20000);

  it("leaves Docs search out without a Docs API key (own-app mode)", async () => {
    const tools = await listTools({ HELPSCOUT_APP_ID: "app", HELPSCOUT_APP_SECRET: "secret" });
    expect(tools.map((t) => t.name).sort()).toEqual(INBOX_TOOLS);
  }, 20000);
});
