/**
 * The bundled MCP server (./mcp/index.js), run as a child process that always
 * holds the current access token.
 *
 * Google access tokens last 1 hour. Core refreshes them and the worker pulls
 * the new one before each request, but `ctx.mcp.startLocalStdio` passes env to
 * the child once, at spawn. So this wrapper is registered with
 * `ctx.mcp.startLocal` and spawns the same server itself: before each call it
 * reads the token and, when it changed, starts a new child with it. The old
 * child gets a grace period for calls still in flight, then is stopped.
 *
 * TODO: drop this once startLocalStdio can re-read its env per call (SDK change).
 */

import { spawn, type ChildProcess } from "node:child_process";
import { StdioMcpClient } from "@hay/plugin-sdk";
import type { HayLogger, McpServerInstance, ToolCallMeta } from "@hay/plugin-sdk";

/** The worker's environment a child may inherit (as startLocalStdio does). */
const INHERITED_ENV = ["PATH", "HOME", "NODE_ENV", "TMPDIR", "TEMP", "TMP", "LANG", "LC_ALL", "TZ"];
const RETIRE_AFTER_MS = 60_000;

export interface TokenBoundServerOptions {
  /** Absolute path of the MCP server's directory (holds index.js). */
  cwd: string;
  /** The current access token, or null when the account is not connected. */
  getToken: () => string | null;
  /** Extra non-secret env for the child. */
  env?: Record<string, string>;
  logger: HayLogger;
  /** Replaceable in tests. */
  spawnProcess?: typeof spawn;
}

interface Running {
  token: string;
  child: ChildProcess;
  client: StdioMcpClient;
}

export function tokenBoundMcpServer(
  options: TokenBoundServerOptions,
): McpServerInstance & { stop(): Promise<void> } {
  const spawnProcess = options.spawnProcess ?? spawn;
  let running: Running | null = null;
  const retiring = new Set<Running>();

  function start(token: string): Running {
    const env: NodeJS.ProcessEnv = {};
    for (const name of INHERITED_ENV) {
      if (process.env[name] !== undefined) env[name] = process.env[name];
    }
    const child = spawnProcess(process.execPath, ["index.js"], {
      cwd: options.cwd,
      env: { ...env, ...options.env, GOOGLE_CALENDAR_ACCESS_TOKEN: token },
      stdio: ["pipe", "pipe", "pipe"],
    });
    child.on("error", (error) => options.logger.error("Google Calendar MCP process error", error));
    const client = new StdioMcpClient({ process: child, logger: options.logger });
    return { token, child, client };
  }

  async function close(entry: Running): Promise<void> {
    await entry.client.stop();
    if (entry.child.exitCode === null) entry.child.kill("SIGTERM");
  }

  function current(): StdioMcpClient {
    const token = options.getToken();
    if (!token) {
      throw new Error("Google Calendar is not connected. Connect it again in the plugin settings.");
    }
    if (running && running.token === token && running.child.exitCode === null) {
      return running.client;
    }
    const previous = running;
    running = start(token);
    if (previous) {
      options.logger.info("Google Calendar access token changed; restarted the MCP server");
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
