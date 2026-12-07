import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { spawn, type ChildProcess } from "child_process";
import { once } from "events";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { createMcpRuntimeAPI, stdioServerEnv, stopAllMcpServers } from "./mcp-runtime.js";
import type {
  HayLogger,
  HayConfigRuntimeAPI,
  HayAuthRuntimeAPI,
  McpServerInstance,
} from "../types/index.js";

// The real spawn, wrapped so tests can count children and reach their processes.
vi.mock("child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("child_process")>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});

/**
 * A minimal stdio MCP server. Its `whoami` tool answers with the TOKEN it was
 * spawned with and its pid; `slow_whoami` answers the same after 150 ms.
 */
const STDIO_SERVER_SOURCE = `
const rl = require("readline").createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id === undefined) return;
  const reply = (result) =>
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }) + "\\n");
  if (message.method === "tools/list") return reply({ tools: [{ name: "whoami" }] });
  if (message.method !== "tools/call") return reply({});
  const whoami = { token: process.env.TOKEN ?? null, pid: process.pid };
  if (message.params.name === "slow_whoami") setTimeout(() => reply(whoami), 150);
  else reply(whoami);
});
`;

describe("stdioServerEnv", () => {
  it("passes the basics and explicit values, not the worker credentials", () => {
    vi.stubEnv("PATH", "/usr/bin");
    vi.stubEnv("HAY_ORG_SETTINGS", "worker-credentials");
    vi.stubEnv("META_APP_SECRET", "host-secret");

    const env = stdioServerEnv({ API_KEY: "k" });

    expect(env.PATH).toBe("/usr/bin");
    expect(env.API_KEY).toBe("k");
    expect(env.HAY_ORG_SETTINGS).toBeUndefined();
    expect(env.META_APP_SECRET).toBeUndefined();
    vi.unstubAllEnvs();
  });
});

describe("MCP Runtime API", () => {
  let logger: HayLogger;
  let config: HayConfigRuntimeAPI;
  let auth: HayAuthRuntimeAPI;
  let onMcpServerStarted: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    logger = {
      info: vi.fn(),
      debug: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    };

    config = {
      get: vi.fn(),
      getOptional: vi.fn(),
      keys: vi.fn(() => []),
    };

    auth = {
      get: vi.fn(() => null),
    };

    onMcpServerStarted = vi.fn();
  });

  describe("Local MCP Server", () => {
    it("should start a local MCP server", async () => {
      const api = createMcpRuntimeAPI({ config, auth, logger, onMcpServerStarted });

      const mockInstance: McpServerInstance = {
        name: "test-server",
        version: "1.0.0",
        stop: vi.fn(),
      };

      const initializer = vi.fn(async () => mockInstance);

      await api.startLocal("test-server", initializer);

      expect(initializer).toHaveBeenCalledWith({
        config,
        auth,
        logger,
      });

      expect(logger.info).toHaveBeenCalledWith("Starting local MCP server: test-server");
      expect(logger.info).toHaveBeenCalledWith("Local MCP server started: test-server");

      expect(onMcpServerStarted).toHaveBeenCalledWith({
        id: "test-server",
        type: "local",
        instance: mockInstance,
      });
    });

    it("should validate server id is present", async () => {
      const api = createMcpRuntimeAPI({ config, auth, logger });

      await expect(
        api.startLocal("", async () => ({ name: "test", version: "1.0.0" })),
      ).rejects.toThrow("MCP server id must be a non-empty string");
    });

    it("should validate initializer is a function", async () => {
      const api = createMcpRuntimeAPI({ config, auth, logger });

      await expect(api.startLocal("test", "not-a-function" as any)).rejects.toThrow(
        "MCP server initializer must be a function",
      );
    });

    it("should prevent duplicate server IDs", async () => {
      const api = createMcpRuntimeAPI({ config, auth, logger });

      const initializer = async () => ({
        name: "test",
        version: "1.0.0",
      });

      await api.startLocal("duplicate-id", initializer);

      await expect(api.startLocal("duplicate-id", initializer)).rejects.toThrow(
        'MCP server with id "duplicate-id" is already running',
      );
    });

    it("should validate initializer returns an object", async () => {
      const api = createMcpRuntimeAPI({ config, auth, logger });

      const badInitializer = async () => null as any;

      await expect(api.startLocal("test", badInitializer)).rejects.toThrow(
        "must return an object (McpServerInstance)",
      );
    });

    it("should support sync initializers", async () => {
      const api = createMcpRuntimeAPI({ config, auth, logger, onMcpServerStarted });

      const mockInstance: McpServerInstance = {
        name: "sync-server",
        version: "1.0.0",
      };

      const syncInitializer = () => mockInstance;

      await api.startLocal("sync-server", syncInitializer);

      expect(onMcpServerStarted).toHaveBeenCalledWith({
        id: "sync-server",
        type: "local",
        instance: mockInstance,
      });
    });

    it("should handle initializer errors gracefully", async () => {
      const api = createMcpRuntimeAPI({ config, auth, logger });

      const errorInitializer = async () => {
        throw new Error("Initialization failed");
      };

      await expect(api.startLocal("error-server", errorInitializer)).rejects.toThrow(
        "Initialization failed",
      );

      expect(logger.error).toHaveBeenCalledWith(
        "Failed to start local MCP server: error-server",
        expect.any(Error),
      );
    });

    it("should pass context to initializer", async () => {
      const api = createMcpRuntimeAPI({ config, auth, logger });

      const initializer = vi.fn(async (ctx) => ({
        name: "context-test",
        version: "1.0.0",
      }));

      await api.startLocal("context-test", initializer);

      expect(initializer).toHaveBeenCalledWith(
        expect.objectContaining({
          config: expect.any(Object),
          auth: expect.any(Object),
          logger: expect.any(Object),
        }),
      );
    });

    it("should log debug info about server instance", async () => {
      const api = createMcpRuntimeAPI({ config, auth, logger });

      const instanceWithStop: McpServerInstance = {
        name: "test",
        version: "1.0.0",
        stop: vi.fn(),
      };

      await api.startLocal("test", async () => instanceWithStop);

      expect(logger.debug).toHaveBeenCalledWith("MCP server instance", {
        id: "test",
        hasStop: true,
      });
    });
  });

  describe("Stdio MCP Server", () => {
    const spawnMock = vi.mocked(spawn);
    let pluginDir: string;
    let instance: Required<McpServerInstance> | undefined;

    const children = (): ChildProcess[] =>
      spawnMock.mock.results.map((result) => result.value as ChildProcess);
    const hasExited = (child: ChildProcess): boolean =>
      child.exitCode !== null || child.signalCode !== null;
    const server = (): Required<McpServerInstance> => {
      if (!instance) throw new Error("The stdio MCP server was not started");
      return instance;
    };
    const whoami = (tool = "whoami"): Promise<{ token: string | null; pid: number }> =>
      server().callTool(tool);

    async function start(
      env?: Record<string, string> | (() => Record<string, string>),
    ): Promise<void> {
      const api = createMcpRuntimeAPI({
        config,
        auth,
        logger,
        pluginDir,
        onMcpServerStarted: (registered) => {
          instance = registered.instance as Required<McpServerInstance>;
        },
      });
      await api.startLocalStdio({
        id: "stdio-mcp",
        command: "node",
        args: ["server.js"],
        cwd: ".",
        env,
        timeout: 5000,
      });
    }

    beforeEach(() => {
      spawnMock.mockClear();
      instance = undefined;
      pluginDir = mkdtempSync(join(tmpdir(), "hay-stdio-mcp-"));
      writeFileSync(join(pluginDir, "server.js"), STDIO_SERVER_SOURCE);
    });

    afterEach(async () => {
      vi.useRealTimers();
      await instance?.stop();
      rmSync(pluginDir, { recursive: true, force: true });
    });

    it("spawns once for a static env", async () => {
      await start({ TOKEN: "static" });

      expect(await server().listTools()).toEqual([{ name: "whoami" }]);
      expect((await whoami()).token).toBe("static");
      expect((await whoami()).token).toBe("static");

      expect(spawnMock).toHaveBeenCalledTimes(1);
    });

    it("reads an env function before every call and reuses the child while it is unchanged", async () => {
      const env = vi.fn(() => ({ TOKEN: "first" }));
      await start(env);
      expect(env).toHaveBeenCalledTimes(1);

      const first = await whoami();
      await server().listTools();
      const second = await whoami();

      expect(env).toHaveBeenCalledTimes(4);
      expect(first.token).toBe("first");
      expect(second.pid).toBe(first.pid);
      expect(spawnMock).toHaveBeenCalledTimes(1);
    });

    it("spawns a new child when the env changed and stops the old one after the grace period", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      let token = "first";
      await start(() => ({ TOKEN: token }));

      const inFlight = whoami("slow_whoami");
      token = "second";
      const after = await whoami();

      expect(after.token).toBe("second");
      expect(spawnMock).toHaveBeenCalledTimes(2);
      const [oldChild, newChild] = children();
      // The call already sent to the old child still gets its answer.
      expect((await inFlight).token).toBe("first");
      expect(hasExited(oldChild)).toBe(false);

      await vi.advanceTimersByTimeAsync(59_000);
      expect(hasExited(oldChild)).toBe(false);

      const oldExit = once(oldChild, "exit");
      await vi.advanceTimersByTimeAsync(1_000);
      await oldExit;
      expect(hasExited(newChild)).toBe(false);
      expect((await whoami()).pid).toBe(after.pid);
    });

    it("spawns a new child when the running one exited", async () => {
      await start({ TOKEN: "static" });
      const before = await whoami();

      const [firstChild] = children();
      const exit = once(firstChild, "exit");
      firstChild.kill("SIGKILL");
      await exit;

      const after = await whoami();
      expect(after.token).toBe("static");
      expect(after.pid).not.toBe(before.pid);
      expect(spawnMock).toHaveBeenCalledTimes(2);
    });

    it("spawns one child for concurrent calls after a change", async () => {
      let token = "first";
      await start(() => ({ TOKEN: token }));
      const before = await whoami();

      token = "second";
      const results = await Promise.all([whoami(), whoami(), whoami()]);

      expect(spawnMock).toHaveBeenCalledTimes(2);
      expect(results.map((result) => result.token)).toEqual(["second", "second", "second"]);
      expect(new Set(results.map((result) => result.pid)).size).toBe(1);
      expect(results[0].pid).not.toBe(before.pid);
    });

    it("stops the current and the retiring children, and refuses calls afterwards", async () => {
      let token = "first";
      await start(() => ({ TOKEN: token }));
      token = "second";
      await whoami();
      const [oldChild, newChild] = children();
      expect(hasExited(oldChild)).toBe(false);

      await server().stop();

      expect(hasExited(oldChild)).toBe(true);
      expect(hasExited(newChild)).toBe(true);
      await expect(whoami()).rejects.toThrow('Stdio MCP server "stdio-mcp" is stopped');
      expect(spawnMock).toHaveBeenCalledTimes(2);
    });

    it("never logs the env", async () => {
      let token = "secret-one";
      await start(() => ({ TOKEN: token }));
      token = "secret-two";
      await whoami();

      const logged = JSON.stringify(
        [logger.debug, logger.info, logger.warn, logger.error].flatMap(
          (log) => vi.mocked(log).mock.calls,
        ),
      );
      expect(logged).toContain("environment changed");
      expect(logged).not.toContain("secret-");
    });

    it("fails the start when the env function throws", async () => {
      const api = createMcpRuntimeAPI({ config, auth, logger, pluginDir });

      await expect(
        api.startLocalStdio({
          id: "stdio-mcp",
          command: "node",
          args: ["server.js"],
          cwd: ".",
          env: () => {
            throw new Error("not connected");
          },
        }),
      ).rejects.toThrow("not connected");
      expect(spawnMock).not.toHaveBeenCalled();
    });
  });

  describe("Tool risk declarations", () => {
    const toolRisk = { read: ["list_things"], write: { create_thing: "note" as const } };

    it("carries toolRisk from startLocal and startExternal registrations", async () => {
      const api = createMcpRuntimeAPI({
        config,
        auth,
        logger,
        pluginDir: "/tmp",
        onMcpServerStarted,
      });
      const instance: McpServerInstance = { listTools: async () => [] };

      await api.startLocal("local-risk", () => instance, { toolRisk });
      await api.startExternal({ id: "remote-risk", url: "https://mcp.example.com", toolRisk });

      expect(onMcpServerStarted).toHaveBeenCalledWith({
        id: "local-risk",
        type: "local",
        instance,
        toolRisk,
      });
      expect(onMcpServerStarted).toHaveBeenCalledWith(
        expect.objectContaining({ id: "remote-risk", type: "external", toolRisk }),
      );
    });

    it("rejects an unknown category at registration", async () => {
      const api = createMcpRuntimeAPI({
        config,
        auth,
        logger,
        pluginDir: "/tmp",
        onMcpServerStarted,
      });
      const bad = { write: { pay: "payment" } } as any;

      await expect(api.startLocal("bad-local", () => ({}), { toolRisk: bad })).rejects.toThrow(
        /Unknown tool category/,
      );
      await expect(
        api.startExternal({ id: "bad-remote", url: "https://mcp.example.com", toolRisk: bad }),
      ).rejects.toThrow(/Unknown tool category/);
      await expect(
        api.startLocalStdio({
          id: "bad-stdio",
          command: "node",
          args: [],
          cwd: ".",
          toolRisk: bad,
        }),
      ).rejects.toThrow(/Unknown tool category/);
      expect(onMcpServerStarted).not.toHaveBeenCalled();
    });
  });

  describe("External MCP Server", () => {
    it("should start an external MCP server", async () => {
      const api = createMcpRuntimeAPI({ config, auth, logger, onMcpServerStarted });

      await api.startExternal({
        id: "external-server",
        url: "http://localhost:3000",
      });

      expect(logger.info).toHaveBeenCalledWith("Starting external MCP server: external-server", {
        url: "http://localhost:3000",
      });

      expect(logger.info).toHaveBeenCalledWith("External MCP server started: external-server", {
        url: "http://localhost:3000",
      });

      expect(onMcpServerStarted).toHaveBeenCalledWith({
        id: "external-server",
        type: "external",
        options: {
          id: "external-server",
          url: "http://localhost:3000",
        },
      });
    });

    it("should validate options is an object", async () => {
      const api = createMcpRuntimeAPI({ config, auth, logger });

      await expect(api.startExternal(null as any)).rejects.toThrow(
        "External MCP options must be an object",
      );
    });

    it("should validate server id is present", async () => {
      const api = createMcpRuntimeAPI({ config, auth, logger });

      await expect(api.startExternal({ id: "", url: "http://localhost:3000" })).rejects.toThrow(
        "External MCP server id must be a non-empty string",
      );
    });

    it("should validate url is present", async () => {
      const api = createMcpRuntimeAPI({ config, auth, logger });

      await expect(api.startExternal({ id: "test", url: "" })).rejects.toThrow(
        "External MCP server url must be a non-empty string",
      );
    });

    it("should prevent duplicate server IDs", async () => {
      const api = createMcpRuntimeAPI({ config, auth, logger });

      await api.startExternal({ id: "duplicate", url: "http://localhost:3000" });

      await expect(
        api.startExternal({ id: "duplicate", url: "http://localhost:3001" }),
      ).rejects.toThrow('MCP server with id "duplicate" is already running');
    });

    it("should support auth headers", async () => {
      const api = createMcpRuntimeAPI({ config, auth, logger, onMcpServerStarted });

      await api.startExternal({
        id: "auth-server",
        url: "http://localhost:3000",
        authHeaders: {
          Authorization: "Bearer token123",
        },
      });

      expect(onMcpServerStarted).toHaveBeenCalledWith({
        id: "auth-server",
        type: "external",
        options: {
          id: "auth-server",
          url: "http://localhost:3000",
          authHeaders: {
            Authorization: "Bearer token123",
          },
        },
      });
    });

    it("should accept authHeaders as a function and leave calling it to the runner", async () => {
      const api = createMcpRuntimeAPI({ config, auth, logger, onMcpServerStarted });
      const authHeaders = vi.fn(() => ({ Authorization: "Bearer token123" }));

      await api.startExternal({ id: "auth-server", url: "http://localhost:3000", authHeaders });

      expect(onMcpServerStarted).toHaveBeenCalledWith(
        expect.objectContaining({ options: expect.objectContaining({ authHeaders }) }),
      );
      expect(authHeaders).not.toHaveBeenCalled();
    });

    it("should validate authHeaders is an object", async () => {
      const api = createMcpRuntimeAPI({ config, auth, logger });

      await expect(
        api.startExternal({
          id: "test",
          url: "http://localhost:3000",
          authHeaders: "not-an-object" as any,
        }),
      ).rejects.toThrow("External MCP server authHeaders must be an object");
    });

    it("should handle server start errors", async () => {
      const api = createMcpRuntimeAPI({
        config,
        auth,
        logger,
        onMcpServerStarted: async () => {
          throw new Error("Platform error");
        },
      });

      await expect(
        api.startExternal({ id: "error-server", url: "http://localhost:3000" }),
      ).rejects.toThrow("Platform error");

      expect(logger.error).toHaveBeenCalledWith(
        "Failed to start external MCP server: error-server",
        expect.any(Error),
      );
    });
  });

  describe("Mixed Server Types", () => {
    it("should allow both local and external servers with different IDs", async () => {
      const api = createMcpRuntimeAPI({ config, auth, logger, onMcpServerStarted });

      await api.startLocal("local-server", async () => ({
        name: "local",
        version: "1.0.0",
      }));

      await api.startExternal({
        id: "external-server",
        url: "http://localhost:3000",
      });

      expect(onMcpServerStarted).toHaveBeenCalledTimes(2);
    });

    it("should prevent duplicate IDs across server types", async () => {
      const api = createMcpRuntimeAPI({ config, auth, logger });

      await api.startLocal("duplicate-id", async () => ({
        name: "local",
        version: "1.0.0",
      }));

      await expect(
        api.startExternal({ id: "duplicate-id", url: "http://localhost:3000" }),
      ).rejects.toThrow('MCP server with id "duplicate-id" is already running');
    });
  });

  describe("stopAllMcpServers", () => {
    it("should stop all local MCP servers", async () => {
      const servers = new Map();

      const stopFn1 = vi.fn(async () => {});
      const stopFn2 = vi.fn(async () => {});

      servers.set("server1", {
        id: "server1",
        type: "local",
        instance: {
          name: "server1",
          version: "1.0.0",
          stop: stopFn1,
        },
      });

      servers.set("server2", {
        id: "server2",
        type: "local",
        instance: {
          name: "server2",
          version: "1.0.0",
          stop: stopFn2,
        },
      });

      await stopAllMcpServers(servers, logger);

      expect(stopFn1).toHaveBeenCalled();
      expect(stopFn2).toHaveBeenCalled();
      expect(servers.size).toBe(0);
      expect(logger.debug).toHaveBeenCalledWith("All MCP servers stopped");
    });

    it("should skip servers without stop method", async () => {
      const servers = new Map();

      servers.set("server1", {
        id: "server1",
        type: "local",
        instance: {
          name: "server1",
          version: "1.0.0",
          // No stop method
        },
      });

      await stopAllMcpServers(servers, logger);

      expect(servers.size).toBe(0);
      expect(logger.debug).toHaveBeenCalledWith("All MCP servers stopped");
    });

    it("should skip external servers", async () => {
      const servers = new Map();

      servers.set("external", {
        id: "external",
        type: "external",
        options: {
          id: "external",
          url: "http://localhost:3000",
        },
      });

      await stopAllMcpServers(servers, logger);

      expect(servers.size).toBe(0);
    });

    it("should handle stop errors gracefully", async () => {
      const servers = new Map();

      const errorStopFn = vi.fn(async () => {
        throw new Error("Stop failed");
      });

      servers.set("error-server", {
        id: "error-server",
        type: "local",
        instance: {
          name: "error-server",
          version: "1.0.0",
          stop: errorStopFn,
        },
      });

      await stopAllMcpServers(servers, logger);

      expect(errorStopFn).toHaveBeenCalled();
      expect(logger.error).toHaveBeenCalledWith(
        "Error stopping MCP server: error-server",
        expect.any(Error),
      );
      expect(servers.size).toBe(0);
    });

    it("should clear all servers even if some fail to stop", async () => {
      const servers = new Map();

      const successStopFn = vi.fn(async () => {});
      const errorStopFn = vi.fn(async () => {
        throw new Error("Stop failed");
      });

      servers.set("success-server", {
        id: "success-server",
        type: "local",
        instance: {
          name: "success-server",
          version: "1.0.0",
          stop: successStopFn,
        },
      });

      servers.set("error-server", {
        id: "error-server",
        type: "local",
        instance: {
          name: "error-server",
          version: "1.0.0",
          stop: errorStopFn,
        },
      });

      await stopAllMcpServers(servers, logger);

      expect(successStopFn).toHaveBeenCalled();
      expect(errorStopFn).toHaveBeenCalled();
      expect(servers.size).toBe(0);
    });
  });
});
