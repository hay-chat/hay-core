/**
 * The wrapper spawns the real MCP server and starts a new one when the access
 * token changes, so tool calls never run with an expired token.
 */
import { spawn } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, expect } from "vitest";
import type { HayLogger } from "@hay/plugin-sdk";
import type { Connection } from "./connection.js";
import { connectionBoundMcpServer } from "./mcp-process.js";

const MCP_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "mcp");
const logger = { debug() {}, info() {}, warn() {}, error() {} } as unknown as HayLogger;

describe("connectionBoundMcpServer", () => {
  it("spawns with the current token and respawns when it changes", async () => {
    let connection: Connection | { missing: string } = {
      apiDomain: "https://www.zohoapis.eu",
      accessToken: "first",
    };
    const spawned: string[] = [];
    const spawnProcess = ((
      command: string,
      args: string[],
      options: { env: NodeJS.ProcessEnv },
    ) => {
      spawned.push(`${options.env.ZOHO_CRM_API_DOMAIN} ${options.env.ZOHO_CRM_ACCESS_TOKEN}`);
      expect(options.env.ZOHO_CRM_LEAD_SOURCE).toBe("Chat");
      return spawn(command, args, options);
    }) as unknown as typeof spawn;

    const server = connectionBoundMcpServer({
      cwd: MCP_DIR,
      getConnection: () => connection,
      env: { ZOHO_CRM_LEAD_SOURCE: "Chat" },
      logger,
      spawnProcess,
    });
    try {
      const tools = await server.listTools!();
      expect(tools.map((t: { name: string }) => t.name)).toContain("zoho_crm_get_customer");
      await server.listTools!();
      expect(spawned).toEqual(["https://www.zohoapis.eu first"]);

      connection = { apiDomain: "https://www.zohoapis.eu", accessToken: "second" };
      expect((await server.listTools!()).length).toBe(7);
      expect(spawned).toEqual(["https://www.zohoapis.eu first", "https://www.zohoapis.eu second"]);

      connection = { missing: "Zoho CRM is not connected yet." };
      await expect(server.listTools!()).rejects.toThrow(/not connected/);
    } finally {
      await server.stop();
    }
  }, 20000);
});
