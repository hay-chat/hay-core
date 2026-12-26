/**
 * The egress proxy: the only thing plugin workers can reach the internet
 * through. HTTP and CONNECT only, no TLS interception, deny by default.
 *
 * A worker identifies itself with the token in its proxy URL
 * (Proxy-Authorization: Basic hay:<token>). The proxy resolves the name itself,
 * checks every address it got, and connects to an address it checked, so a
 * name that changes between check and connect gains nothing.
 */
import http, { type IncomingMessage, type ServerResponse } from "http";
import net, { isIP, type Socket } from "net";
import dns from "dns";
import {
  parseAllowRule,
  isAllowed,
  isBlockedAddress,
  validHost,
  type AllowRule,
} from "./egress-policy";
import { log } from "./log";

export interface WorkerGrant {
  pluginId: string;
  orgId: string;
  allow: string[];
}

interface Grant {
  pluginId: string;
  orgId: string;
  rules: AllowRule[];
  active: number;
  /** Requests waiting for their name lookup; they count against the connection limit. */
  pending: number;
}

export interface EgressLimits {
  maxConnectionsPerWorker: number;
  idleTimeoutMs: number;
  maxDurationMs: number;
}

export const DEFAULT_LIMITS: EgressLimits = {
  maxConnectionsPerWorker: 64,
  idleTimeoutMs: 120_000,
  maxDurationMs: 15 * 60_000,
};

const LOOKUP_TIMEOUT_MS = 5_000;
const MAX_PROXY_CONNECTIONS = 1024;
const HEADERS_TIMEOUT_MS = 10_000;

type Lookup = (host: string) => Promise<string[]>;
/** Opens the connection to an address the proxy already validated. Replaceable in tests. */
type Connect = (address: string, port: number) => Socket;

const systemLookup: Lookup = async (host) => {
  const results = await dns.promises.lookup(host, { all: true, verbatim: true });
  return results.map((result) => result.address);
};

export class EgressProxy {
  private readonly grants = new Map<string, Grant>();
  readonly decisions = { allowed: 0, denied: 0 };

  constructor(
    private readonly limits: EgressLimits = DEFAULT_LIMITS,
    private readonly lookup: Lookup = systemLookup,
    private readonly connect: Connect = (address, port) => net.connect({ host: address, port }),
  ) {}

  grant(token: string, worker: WorkerGrant): void {
    const rules = worker.allow
      .map(parseAllowRule)
      .filter((rule): rule is AllowRule => rule !== null);
    this.grants.set(token, {
      pluginId: worker.pluginId,
      orgId: worker.orgId,
      rules,
      active: 0,
      pending: 0,
    });
  }

  revoke(token: string): void {
    this.grants.delete(token);
  }

  createServer(): http.Server {
    // A failure while serving one request must not take the proxy, and every grant with it, down.
    const server = http.createServer((req, res) => {
      this.handleHttp(req, res).catch((error) => {
        log.warn("egress request failed", { kind: "http", err: String(error) });
        failResponse(res);
      });
    });
    server.on("connect", (req, socket: Socket, head) => {
      this.handleConnect(req, socket, head).catch((error) => {
        log.warn("egress request failed", { kind: "connect", err: String(error) });
        socket.destroy();
      });
    });
    server.maxConnections = MAX_PROXY_CONNECTIONS;
    server.headersTimeout = HEADERS_TIMEOUT_MS;
    return server;
  }

  private identify(req: IncomingMessage): Grant | null {
    const header = req.headers["proxy-authorization"];
    if (typeof header !== "string" || !header.startsWith("Basic ")) return null;
    const decoded = Buffer.from(header.slice(6), "base64").toString("utf8");
    const token = decoded.slice(decoded.indexOf(":") + 1);
    return this.grants.get(token) ?? null;
  }

  /**
   * Decide whether `host:port` may be reached and, if so, which address to
   * connect to. Every address the name resolves to must be public.
   */
  private async authorize(
    grant: Grant | null,
    host: string,
    port: number,
    kind: string,
  ): Promise<{ address: string } | { denied: string }> {
    // `detail` is for the log only; the worker sees `reason`.
    const deny = (reason: string, detail?: string): { denied: string } => {
      this.decisions.denied++;
      log.warn("egress deny", {
        kind,
        pluginId: grant?.pluginId,
        orgId: grant?.orgId,
        host,
        port,
        reason,
        detail,
      });
      return { denied: reason };
    };
    if (!grant) return deny("unknown worker");
    if (isIP(host.replace(/^\[|\]$/g, "")) !== 0) return deny("ip literal");
    const name = host.toLowerCase().replace(/\.$/, "");
    if (!validHost(name)) return deny("not a valid host name");
    if (!isAllowed(grant.rules, name, port)) return deny("host not declared by the plugin");
    if (grant.active + grant.pending >= this.limits.maxConnectionsPerWorker)
      return deny("too many connections");
    let addresses: string[];
    grant.pending++;
    try {
      addresses = await this.lookupWithTimeout(name);
    } catch {
      return deny("name did not resolve");
    } finally {
      grant.pending--;
    }
    if (addresses.length === 0) return deny("name did not resolve");
    const internal = addresses.find(isBlockedAddress);
    if (internal) return deny("resolves to a non-public address", internal);
    this.decisions.allowed++;
    log.info("egress allow", {
      kind,
      pluginId: grant.pluginId,
      orgId: grant.orgId,
      host,
      port,
    });
    return { address: addresses[0] };
  }

  private async lookupWithTimeout(name: string): Promise<string[]> {
    let timer: NodeJS.Timeout | undefined;
    const expired = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error("name lookup timed out")), LOOKUP_TIMEOUT_MS);
    });
    try {
      return await Promise.race([this.lookup(name), expired]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async handleConnect(req: IncomingMessage, client: Socket, head: Buffer): Promise<void> {
    client.on("error", () => client.destroy());
    const grant = this.identify(req);
    const target = /^(.+):(\d{1,5})$/.exec(req.url ?? "");
    if (!target) {
      client.end("HTTP/1.1 400 Bad Request\r\n\r\n");
      return;
    }
    const result = await this.authorize(grant, target[1], Number(target[2]), "connect");
    if ("denied" in result) {
      client.end(`HTTP/1.1 403 Forbidden\r\n\r\n${result.denied}`);
      return;
    }
    if (client.destroyed) return;
    grant!.active++;
    // Registered first, so the slot is released however the tunnel ends.
    client.once("close", () => grant!.active--);
    const upstream = this.connect(result.address, Number(target[2]));
    const closeOnce = (): void => {
      upstream.destroy();
      client.destroy();
    };
    upstream.once("connect", () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    upstream.on("error", closeOnce);
    upstream.on("close", closeOnce);
    client.on("close", closeOnce);
    for (const socket of [upstream, client])
      socket.setTimeout(this.limits.idleTimeoutMs, closeOnce);
    setTimeout(closeOnce, this.limits.maxDurationMs).unref();
  }

  private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const grant = this.identify(req);
    let url: URL;
    try {
      url = new URL(req.url ?? "");
    } catch {
      res.writeHead(400).end();
      return;
    }
    if (url.protocol !== "http:") {
      res.writeHead(400).end();
      return;
    }
    const port = url.port ? Number(url.port) : 80;
    const result = await this.authorize(grant, url.hostname, port, "http");
    if ("denied" in result) {
      res.writeHead(403, { "content-type": "text/plain" }).end(result.denied);
      return;
    }
    if (res.destroyed) return;
    grant!.active++;
    // Registered first, so the slot is released however the request ends.
    res.once("close", () => grant!.active--);
    const headers = { ...req.headers };
    delete headers["proxy-authorization"];
    delete headers["proxy-connection"];
    const upstream = http.request(
      {
        // No `agent` on purpose: with createConnection and no agent, Node dials through
        // createConnection only, so no pooled keep-alive socket opened for another worker's
        // checked address can carry this request (agent: false would ignore createConnection).
        createConnection: () => this.connect(result.address, port),
        method: req.method,
        path: `${url.pathname}${url.search}`,
        headers: { ...headers, host: url.host },
        timeout: this.limits.idleTimeoutMs,
      },
      (response) => {
        // Runs outside handleHttp's promise: anything thrown here would end the process.
        try {
          const status = response.statusCode ?? 502;
          if (status < 200 || status > 599) throw new Error(`upstream status ${status}`);
          res.writeHead(status, response.headers);
          response.pipe(res);
        } catch (error) {
          log.warn("egress response refused", { pluginId: grant!.pluginId, err: String(error) });
          upstream.destroy();
          failResponse(res);
        }
      },
    );
    upstream.on("timeout", () => upstream.destroy());
    upstream.on("error", () => failResponse(res));
    req.pipe(upstream);
  }
}

/** Answer 502, or cut the connection if a response is already under way. */
function failResponse(res: ServerResponse): void {
  if (!res.headersSent) res.writeHead(502).end();
  else if (!res.writableEnded) res.destroy();
}
