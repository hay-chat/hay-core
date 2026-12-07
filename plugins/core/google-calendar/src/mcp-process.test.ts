/**
 * The wrapper spawns the real MCP server and starts a new one when the access
 * token changes, so tool calls never run with an expired token.
 */
import { spawn } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, expect } from "vitest";
import type { HayLogger } from "@hay/plugin-sdk";
import { tokenBoundMcpServer } from "./mcp-process.js";

const MCP_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "mcp");
const logger = { debug() {}, info() {}, warn() {}, error() {} } as unknown as HayLogger;

describe("tokenBoundMcpServer", () => {
  it("spawns with the current token and respawns when it changes", async () => {
    let token: string | null = "first";
    const spawned: string[] = [];
    const spawnProcess = ((
      command: string,
      args: string[],
      options: { env: NodeJS.ProcessEnv },
    ) => {
      spawned.push(String(options.env.GOOGLE_CALENDAR_ACCESS_TOKEN));
      return spawn(command, args, options);
    }) as unknown as typeof spawn;

    const server = tokenBoundMcpServer({
      cwd: MCP_DIR,
      getToken: () => token,
      env: { GOOGLE_CALENDAR_SLOT_MINUTES: "45" },
      logger,
      spawnProcess,
    });
    try {
      const tools = await server.listTools!();
      expect(tools.map((t: { name: string }) => t.name)).toContain("get_available_slots");
      await server.listTools!();
      expect(spawned).toEqual(["first"]);

      token = "second";
      expect((await server.listTools!()).length).toBe(7);
      expect(spawned).toEqual(["first", "second"]);

      token = null;
      await expect(server.listTools!()).rejects.toThrow(/not connected/);
    } finally {
      await server.stop();
    }
  }, 20000);
});
