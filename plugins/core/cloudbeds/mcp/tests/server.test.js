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
  "cloudbeds_add_reservation_request",
  "cloudbeds_cancel_reservation",
  "cloudbeds_change_reservation_dates",
  "cloudbeds_check_availability",
  "cloudbeds_find_reservation",
  "cloudbeds_get_property_info",
];
const READ_TOOLS = [
  "cloudbeds_check_availability",
  "cloudbeds_find_reservation",
  "cloudbeds_get_property_info",
];

describe("cloudbeds MCP server (stdio)", () => {
  it("serves exactly the six tools, classified and labelled in en and pt-BR", async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.join(__dirname, "..", "index.js")],
      env: { ...process.env, CLOUDBEDS_ACCESS_TOKEN: "cbat_test" },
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
        expect(tool.annotations.readOnlyHint).toBe(READ_TOOLS.includes(tool.name));
      }
      const cancel = tools.find((t) => t.name === "cloudbeds_cancel_reservation");
      expect(cancel._meta["chat.hay/category"]).toBe("destructive");
      for (const locale of ["en", "pt-BR"]) {
        const messages = require(`../../i18n/${locale}.json`);
        expect(Object.keys(messages.tools).sort()).toEqual(EXPECTED_TOOLS);
        for (const name of EXPECTED_TOOLS) {
          expect(messages.tools[name].label).toBeTruthy();
          expect(messages.tools[name].description).toBeTruthy();
        }
        expect(messages.summary.length).toBeLessThanOrEqual(110);
      }
    } finally {
      await client.close();
    }
  }, 20000);
});
