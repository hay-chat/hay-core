/**
 * The plugin-host supervisor: starts, stops and reports on plugin workers for
 * core, and streams their output back. It runs in the `plugin-host` container,
 * which holds none of core's secrets and has no route to the database.
 *
 * Core talks to it over a unix socket (see protocol.ts). The supervisor loads
 * no plugin code itself.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "http";
import { chmodSync, chownSync, mkdirSync, realpathSync, rmSync } from "fs";
import path from "path";
import { randomBytes, randomInt } from "crypto";
import type { ChildProcess } from "child_process";
import { log } from "./log";
import { socketConfirmedGone } from "./socket-probe";
import { removeWorkerDir, type Launcher, type LaunchSpec } from "./launcher";
import {
  CORE_SOCKET_PATTERN,
  WORKER_ID_PATTERN,
  TIER_NAMES,
  type EgressDecisions,
  type HostStatus,
  type ReapResponse,
  type StartWorkerRequest,
  type StartWorkerResponse,
  type WorkerEvent,
} from "./protocol";

const LOG_BACKLOG_LINES = 200;
/** A worker that never prints a newline must not grow the supervisor's memory. */
const MAX_LOG_LINE_CHARS = 64 * 1024;
/** Log output forwarded per worker in one window; the rest of the window is dropped. */
const LOG_BUDGET_BYTES = 1024 * 1024;
const LOG_BUDGET_WINDOW_MS = 60_000;

type LogEvent = Extract<WorkerEvent, { type: "log" }>;
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const STOP_GRACE_MS = 5000;
/** Loopback ports the workers' bridges use. Chosen per worker; only meaningful inside its sandbox. */
const BRIDGE_PORT_MIN = 31000;
const BRIDGE_PORT_MAX = 31999;

export interface SupervisorOptions {
  launcher: Launcher;
  tierReason: string | null;
  mode: "strict" | "degraded";
  /** Application root (contains packages/, node_modules/ and plugins/). */
  rootDir: string;
  /** Directory for per-worker directories. */
  workersDir: string;
  apiSocket: string;
  /** Egress hooks; null when the proxy is not configured. */
  egress: EgressRegistrar | null;
  controlSocket: string;
  /** Group core runs in; owns the control socket when the supervisor runs as root. */
  coreGid: number;
  /** Delay between the two probes that must both fail before a worker's core counts as gone. */
  probeRecheckMs?: number;
}

/** What the supervisor needs from the egress proxy. */
export interface EgressRegistrar {
  socketPath: string;
  /** Allow `token` to reach `allow` on behalf of a worker. Rejects if the proxy is unreachable. */
  register(
    token: string,
    worker: { pluginId: string; orgId: string; allow: string[] },
  ): Promise<void>;
  revoke(token: string): Promise<void>;
  /** The proxy's decision counts, or null when it cannot be reached. */
  decisions(): Promise<EgressDecisions | null>;
}

interface RunningWorker {
  id: string;
  spec: LaunchSpec;
  child: ChildProcess;
  egressToken: string | null;
  backlog: WorkerEvent[];
  subscribers: Set<(event: WorkerEvent) => void>;
  exited: WorkerEvent | null;
  bridgePorts: number[];
}

export class Supervisor {
  private readonly workers = new Map<string, RunningWorker>();
  private readonly usedPorts = new Set<number>();
  private server: Server | null = null;
  private readonly allowedRoots: string[];

  constructor(private readonly options: SupervisorOptions) {
    this.allowedRoots = [path.join(options.rootDir, "plugins")];
  }

  async listen(): Promise<void> {
    mkdirSync(this.options.workersDir, { recursive: true });
    mkdirSync(path.dirname(this.options.controlSocket), { recursive: true });
    rmSync(this.options.controlSocket, { force: true });
    this.server = createServer((req, res) => {
      this.handle(req, res).catch((error: unknown) => {
        log.error("Control request failed", { err: String(error) });
        if (!res.headersSent) sendJson(res, 500, { error: "Internal error" });
        else res.end();
      });
    });
    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(this.options.controlSocket, resolve);
    });
    // Only core (same group) may drive the supervisor.
    chmodSync(this.options.controlSocket, 0o660);
    if (process.getuid?.() === 0) {
      chownSync(this.options.controlSocket, process.getuid(), this.options.coreGid);
    }
  }

  async close(): Promise<void> {
    await Promise.all([...this.workers.keys()].map((id) => this.stopWorker(id)));
    await new Promise<void>((resolve) => this.server?.close(() => resolve()) ?? resolve());
  }

  async status(): Promise<HostStatus> {
    const egressDecisions = (await this.options.egress?.decisions()) ?? null;
    return {
      tier: this.options.launcher.tier,
      tierName: TIER_NAMES[this.options.launcher.tier],
      reason: this.options.tierReason,
      mode: this.options.mode,
      egress: egressDecisions ? "ready" : "unavailable",
      egressDecisions,
      workers: this.workers.size,
    };
  }

  /**
   * Stop the workers whose core is gone: a worker's token is known only to the
   * core process that started it, so once that core's plugin API socket is gone
   * (refused or missing) nothing can use the worker. Workers of a core that is still up
   * (a deploy swap starts the new core before the old one stops) are left alone.
   * The stopped workers' API tokens go back to the caller, which revokes them
   * because the core that would have done so is gone.
   */
  async reap(): Promise<ReapResponse> {
    const orphans: RunningWorker[] = [];
    await Promise.all(
      [...this.workers.values()].map(async (worker) => {
        // Only a socket that is gone on two probes a few seconds apart counts; a core
        // under load can be slow to accept without being gone.
        if (await socketConfirmedGone(worker.spec.apiSocket, this.options.probeRecheckMs))
          orphans.push(worker);
      }),
    );
    const apiTokens = orphans.flatMap((worker) => worker.spec.env.HAY_API_TOKEN ?? []);
    await Promise.all(orphans.map((worker) => this.stopWorker(worker.id)));
    return { stopped: orphans.length, apiTokens };
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://supervisor");
    const parts = url.pathname.split("/").filter(Boolean);

    if (req.method === "GET" && url.pathname === "/status") {
      return sendJson(res, 200, await this.status());
    }
    if (req.method === "POST" && url.pathname === "/workers") {
      const body = (await readJson(req)) as StartWorkerRequest;
      const result = await this.startWorker(body);
      return sendJson(res, result.status, result.body);
    }
    if (req.method === "POST" && url.pathname === "/reap") {
      return sendJson(res, 200, await this.reap());
    }
    if (parts[0] === "workers" && parts.length >= 2 && WORKER_ID_PATTERN.test(parts[1])) {
      const id = parts[1];
      if (req.method === "DELETE" && parts.length === 2) {
        await this.stopWorker(id);
        return sendJson(res, 200, { stopped: true });
      }
      if (req.method === "GET" && parts[2] === "events") {
        return this.streamEvents(id, res);
      }
    }
    sendJson(res, 404, { error: "Not found" });
  }

  private async startWorker(
    request: StartWorkerRequest,
  ): Promise<{ status: number; body: StartWorkerResponse | { error: string } }> {
    const invalid = this.validate(request);
    if (invalid) return { status: invalid.status, body: { error: invalid.error } };
    const { launcher, mode } = this.options;

    if (request.custom && launcher.tier === 3 && mode === "strict") {
      log.error("Refusing to start a custom plugin: workers are not isolated from each other", {
        pluginId: request.pluginId,
        tier: launcher.tier,
        reason: this.options.tierReason,
      });
      return {
        status: 403,
        body: {
          error:
            "This host cannot isolate plugins from each other, so custom plugins are refused " +
            "(PLUGIN_ISOLATION=strict). See SELF_HOSTING.md.",
        },
      };
    }
    if (this.workers.has(request.id)) {
      return { status: 409, body: { error: "Worker already running" } };
    }

    const workerDir = path.join(this.options.workersDir, request.id);
    const bridgePorts = [this.allocateBridgePort(), this.allocateBridgePort()];
    let egressToken: string | null = null;
    let spec: LaunchSpec | undefined;
    try {
      spec = this.buildSpec(request, workerDir, bridgePorts);
      egressToken = await this.prepare(request, spec, bridgePorts);
      if (egressToken) {
        await this.options.egress!.register(egressToken, {
          pluginId: request.pluginId,
          orgId: request.orgId,
          allow: request.egressAllow,
        });
      }

      const child = launcher.spawn(spec);
      const worker: RunningWorker = {
        id: request.id,
        spec,
        child,
        egressToken,
        backlog: [],
        subscribers: new Set(),
        exited: null,
        bridgePorts,
      };
      this.workers.set(request.id, worker);
      this.watch(worker);
      return {
        status: 200,
        body: { socketPath: spec.workerSocket, pid: child.pid ?? null },
      };
    } catch (error) {
      this.releasePorts(bridgePorts);
      if (egressToken) await this.options.egress?.revoke(egressToken).catch(() => undefined);
      // Releases the worker's user id (tier 2) and anything it left in its directory.
      if (spec) {
        try {
          await launcher.cleanup(spec);
        } catch (cleanupError) {
          log.warn("Worker cleanup failed", { id: request.id, err: String(cleanupError) });
        }
      }
      removeWorkerDir(workerDir);
      log.error("Failed to start worker", { id: request.id, err: String(error) });
      return { status: 500, body: { error: `Failed to start worker: ${String(error)}` } };
    }
  }

  private validate(request: StartWorkerRequest): { status: number; error: string } | null {
    if (!request || typeof request !== "object") return { status: 400, error: "Invalid request" };
    if (!WORKER_ID_PATTERN.test(request.id ?? ""))
      return { status: 400, error: "Invalid worker id" };
    if (typeof request.pluginPath !== "string" || typeof request.orgId !== "string") {
      return { status: 400, error: "Invalid request" };
    }
    if (
      typeof request.apiSocket !== "string" ||
      path.dirname(request.apiSocket) !== path.dirname(this.options.apiSocket) ||
      !CORE_SOCKET_PATTERN.test(path.basename(request.apiSocket))
    ) {
      return { status: 400, error: "Invalid plugin API socket" };
    }
    let real: string;
    try {
      real = realpathSync(request.pluginPath);
    } catch {
      return { status: 400, error: "Plugin directory not found" };
    }
    if (!this.allowedRoots.some((root) => real === root || real.startsWith(`${root}${path.sep}`))) {
      return { status: 400, error: "Plugin directory outside the plugins root" };
    }
    return null;
  }

  private buildSpec(
    request: StartWorkerRequest,
    workerDir: string,
    bridgePorts: number[],
  ): LaunchSpec {
    const { rootDir, egress } = this.options;
    const pluginPath = realpathSync(request.pluginPath);
    return {
      id: request.id,
      workerDir,
      workerSocket: path.join(workerDir, "worker.sock"),
      pluginPath,
      rootDir,
      runnerPath: path.join(rootDir, "packages/plugin-sdk/dist/runner/index.js"),
      args: [
        `--plugin-path=${pluginPath}`,
        `--org-id=${request.orgId}`,
        `--port=${bridgePorts[0]}`,
        "--mode=production",
      ],
      env: {},
      apiSocket: request.apiSocket,
      egressSocket: egress?.socketPath ?? null,
    };
  }

  /** Create the worker directory and the complete environment its process will get. Returns the egress token, if any. */
  private async prepare(
    request: StartWorkerRequest,
    spec: LaunchSpec,
    bridgePorts: number[],
  ): Promise<string | null> {
    const { launcher } = this.options;
    const workerDir = spec.workerDir;
    await launcher.prepareDir(spec);
    const sockets = launcher.sockets(spec);

    const env: Record<string, string> = {
      ...request.env,
      PATH: "/usr/local/bin:/usr/bin:/bin",
      HOME: workerDir,
      HAY_WORKER_SOCKET: sockets.worker,
      HAY_API_SOCKET: sockets.api,
      HAY_API_BRIDGE_PORT: String(bridgePorts[0]),
      HAY_API_URL: `http://127.0.0.1:${bridgePorts[0]}`,
    };
    let egressToken: string | null = null;
    if (sockets.egress) {
      const token = randomToken();
      egressToken = token;
      const proxyUrl = `http://hay:${token}@127.0.0.1:${bridgePorts[1]}`;
      Object.assign(env, {
        HAY_EGRESS_SOCKET: sockets.egress,
        HAY_EGRESS_BRIDGE_PORT: String(bridgePorts[1]),
        HTTP_PROXY: proxyUrl,
        HTTPS_PROXY: proxyUrl,
        http_proxy: proxyUrl,
        https_proxy: proxyUrl,
        NO_PROXY: "127.0.0.1,localhost",
        no_proxy: "127.0.0.1,localhost",
        NODE_USE_ENV_PROXY: "1",
      });
    }
    spec.env = env;
    return egressToken;
  }

  private watch(worker: RunningWorker): void {
    let windowStart = 0;
    let windowBytes = 0;
    let truncated = false;
    /** The event to forward for a log line: itself, one notice per window, or nothing. */
    const withinLogBudget = (event: LogEvent): LogEvent | null => {
      const now = Date.now();
      if (now - windowStart >= LOG_BUDGET_WINDOW_MS) {
        windowStart = now;
        windowBytes = 0;
        truncated = false;
      }
      windowBytes += Buffer.byteLength(event.line);
      if (windowBytes <= LOG_BUDGET_BYTES) return event;
      if (truncated) return null;
      truncated = true;
      return { ...event, line: "log output truncated" };
    };
    const push = (incoming: WorkerEvent): void => {
      const event = incoming.type === "log" ? withinLogBudget(incoming) : incoming;
      if (!event) return;
      if (event.type === "log") {
        worker.backlog.push(event);
        if (worker.backlog.length > LOG_BACKLOG_LINES) worker.backlog.shift();
      }
      for (const subscriber of worker.subscribers) subscriber(event);
    };
    const pipe = (stream: "stdout" | "stderr"): void => {
      let pending = "";
      worker.child[stream]?.on("data", (chunk: Buffer) => {
        pending += chunk.toString("utf8");
        const lines = pending.split("\n");
        pending = lines.pop() ?? "";
        for (const line of lines) if (line) push({ type: "log", stream, line });
        if (pending.length > MAX_LOG_LINE_CHARS) {
          push({ type: "log", stream, line: pending.slice(0, MAX_LOG_LINE_CHARS) });
          pending = "";
        }
      });
      worker.child[stream]?.on("end", () => {
        if (pending) push({ type: "log", stream, line: pending });
      });
    };
    pipe("stdout");
    pipe("stderr");

    worker.child.on("error", (error) => {
      push({ type: "log", stream: "stderr", line: `spawn error: ${String(error)}` });
    });
    worker.child.on("exit", (code, signal) => {
      const event: WorkerEvent = { type: "exit", code, signal };
      worker.exited = event;
      this.workers.delete(worker.id);
      this.releasePorts(worker.bridgePorts);
      void this.finish(worker).finally(() => {
        push(event);
        worker.subscribers.clear();
      });
    });
  }

  private async finish(worker: RunningWorker): Promise<void> {
    if (worker.egressToken)
      await this.options.egress?.revoke(worker.egressToken).catch(() => undefined);
    try {
      await this.options.launcher.cleanup(worker.spec);
    } catch (error) {
      log.warn("Worker cleanup failed", { id: worker.id, err: String(error) });
    }
    removeWorkerDir(worker.spec.workerDir);
  }

  private async stopWorker(id: string): Promise<void> {
    const worker = this.workers.get(id);
    if (!worker) return;
    const exited = new Promise<void>((resolve) => worker.child.once("exit", () => resolve()));
    this.options.launcher.signal(worker.child, worker.spec, "SIGTERM");
    const timer = setTimeout(
      () => this.options.launcher.signal(worker.child, worker.spec, "SIGKILL"),
      STOP_GRACE_MS,
    );
    await exited;
    clearTimeout(timer);
  }

  private streamEvents(id: string, res: ServerResponse): void {
    const worker = this.workers.get(id);
    if (!worker) return sendJson(res, 404, { error: "Worker not running" });
    res.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-store" });
    const send = (event: WorkerEvent): void => {
      res.write(`${JSON.stringify(event)}\n`);
      if (event.type === "exit") res.end();
    };
    for (const event of worker.backlog) send(event);
    worker.subscribers.add(send);
    res.on("close", () => worker.subscribers.delete(send));
  }

  private allocateBridgePort(): number {
    for (let attempt = 0; attempt < 200; attempt++) {
      const port = randomInt(BRIDGE_PORT_MIN, BRIDGE_PORT_MAX + 1);
      if (!this.usedPorts.has(port)) {
        this.usedPorts.add(port);
        return port;
      }
    }
    throw new Error("No free bridge port");
  }

  private releasePorts(ports: number[]): void {
    for (const port of ports) this.usedPorts.delete(port);
  }
}

function randomToken(): string {
  return randomBytes(24).toString("hex");
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new Error("Request body too large");
    chunks.push(chunk as Buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}
