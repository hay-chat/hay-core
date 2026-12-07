/**
 * The bundled MCP server (./mcp/index.js), run as a child process that always
 * holds the current access token.
 *
 * Zoho CRM access tokens last 1 hour. Core refreshes them and the worker pulls
 * the new one before each request, but `ctx.mcp.startLocalStdio` passes env to
 * the child once, at spawn. So this wrapper is registered with
 * `ctx.mcp.startLocal` and spawns the same server itself: before each call it
 * reads the connection and, when the token or API domain changed, starts a new
 * child with it. The old child gets a grace period for calls still in flight,
 * then is stopped. Same approach as the Olist ERP plugin.
 *
 * TODO: drop this once startLocalStdio can re-read its env per call (SDK change).
 */

import { spawn, type ChildProcess } from "node:child_process";
import { StdioMcpClient } from "@hay/plugin-sdk";
import type { HayLogger, McpServerInstance, ToolCallMeta } from "@hay/plugin-sdk";
import type { Connection } from "./connection.js";

/** The worker's environment a child may inherit (as startLocalStdio does). */
const INHERITED_ENV = ["PATH", "HOME", "NODE_ENV", "TMPDIR", "TEMP", "TMP", "LANG", "LC_ALL", "TZ"];
const RETIRE_AFTER_MS = 60_000;

export interface ConnectionBoundServerOptions {
  /** Absolute path of the MCP server's directory (holds index.js). */
  cwd: string;
  /** The current connection, or a sentence saying what is missing. */
  getConnection: () => Connection | { missing: string };
  /** Extra non-secret env for the child. */
  env?: Record<string, string>;
  logger: HayLogger;
  /** Replaceable in tests. */
  spawnProcess?: typeof spawn;
}

interface Running {
  key: string;
  child: ChildProcess;
  client: StdioMcpClient;
}

export function connectionBoundMcpServer(
  options: ConnectionBoundServerOptions,
): McpServerInstance & { stop(): Promise<void> } {
  const spawnProcess = options.spawnProcess ?? spawn;
  let running: Running | null = null;
  const retiring = new Set<Running>();

  function start(connection: Connection, key: string): Running {
    const env: NodeJS.ProcessEnv = {};
    for (const name of INHERITED_ENV) {
      if (process.env[name] !== undefined) env[name] = process.env[name];
    }
    const child = spawnProcess(process.execPath, ["index.js"], {
      cwd: options.cwd,
      env: {
        ...env,
        ...options.env,
        ZOHO_CRM_API_DOMAIN: connection.apiDomain,
        ZOHO_CRM_ACCESS_TOKEN: connection.accessToken,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    child.on("error", (error) => options.logger.error("Zoho CRM MCP process error", error));
    const client = new StdioMcpClient({ process: child, logger: options.logger });
    return { key, child, client };
  }

  async function close(entry: Running): Promise<void> {
    await entry.client.stop();
    if (entry.child.exitCode === null) entry.child.kill("SIGTERM");
  }

  function current(): StdioMcpClient {
    const connection = options.getConnection();
    if ("missing" in connection) throw new Error(connection.missing);
    const key = `${connection.apiDomain} ${connection.accessToken}`;
    if (running && running.key === key && running.child.exitCode === null) {
      return running.client;
    }
    const previous = running;
    running = start(connection, key);
    if (previous) {
      options.logger.info("Zoho CRM access token changed; restarted the MCP server");
      retiring.add(previous);
      setTimeout(() => {
        retiring.delete(previous);
        void close(previous);
      }, RETIRE_AFTER_MS).unref();
    }
    return running.client;
  }

  return {
    async listTools() {
      return current().listTools();
    },
    async callTool(name: string, args?: Record<string, unknown>, meta?: ToolCallMeta) {
      return current().callTool(name, args ?? {}, meta as Record<string, unknown> | undefined);
    },
    async stop() {
      const all = [...retiring, ...(running ? [running] : [])];
      retiring.clear();
      running = null;
      await Promise.all(all.map(close));
    },
  };
}
