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
  "mews_add_staff_note",
  "mews_check_availability",
  "mews_find_reservation",
  "mews_get_property_info",
  "mews_list_guest_reservations",
  "mews_request_booking",
];

describe("mews MCP server (stdio)", () => {
  it("serves exactly the guest-support tool set, each classified and prefixed", async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.join(__dirname, "..", "index.js")],
      env: { ...process.env, MEWS_CLIENT_TOKEN: "c", MEWS_ACCESS_TOKEN: "a", MEWS_CLIENT_NAME: "Test 1.0.0" },
      stderr: "pipe",
    });
    const client = new Client({ name: "test", version: "0.0.0" });
    try {
      await client.connect(transport);
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual(EXPECTED_TOOLS);
      for (const tool of tools) {
        expect(tool.name.startsWith("mews_")).toBe(true);
        expect(tool.description.length).toBeGreaterThan(20);
        expect(tool.inputSchema.type).toBe("object");
        expect(typeof tool.annotations?.readOnlyHint).toBe("boolean");
      }
      const booking = tools.find((t) => t.name === "mews_request_booking");
      expect(booking.annotations.destructiveHint).toBe(true);
      expect(booking._meta["chat.hay/category"]).toBe("destructive");
    } finally {
      await client.close();
    }
  }, 20000);
});
