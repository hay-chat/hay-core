/**
 * The browser egress proxy: the only way out for the Chromium that renders web
 * pages. Chromium is started with this proxy and no bypass, so it never resolves
 * a name or opens a connection itself. For each CONNECT the proxy resolves the
 * name once, refuses anything that is not a public address, and dials the
 * address it checked. Redirects and sub-requests are new CONNECTs, so each one
 * is checked the same way.
 *
 * HTTPS only: the TLS session runs end to end between Chromium and the site, and
 * plain-HTTP forwarding is refused. No core imports, so it also runs as its own
 * container (`main.ts`).
 */
import http, { type IncomingMessage, type ServerResponse } from "http";
import { isIP, type Socket } from "net";
import { isBlockedAddress } from "../utils/address-policy";
import {
  directConnect,
  openTunnel,
  resolvePublicAddress,
  systemLookup,
  type CheckedAddress,
  type Connect,
  type Lookup,
} from "../utils/checked-dial";
import { validHost } from "../plugin-host/egress-policy";

/**
 * The one plain-HTTP request the proxy answers itself. Core loads it in the
 * browser before rendering anything: the marker only comes back when the
 * browser sends even loopback requests to this proxy.
 */
export const PROXY_CHECK_URL = "http://127.0.0.1/hay-browser-egress";
// An inline icon, so loading the page asks the proxy for nothing else.
export const PROXY_CHECK_BODY =
  '<!doctype html><link rel="icon" href="data:,"><title>hay-browser-egress</title>';

export interface BrowserEgressDecision {
  allowed: boolean;
  /** Host and port only: never a path or query string. */
  host: string;
  port: number;
  reason?: string;
  /** The refused address, for the operator's log. */
  detail?: string;
}

export interface BrowserEgressOptions {
  /** Ports a tunnel may be opened to. */
  ports: readonly number[];
  /** Tunnels open or being opened at once. */
  maxConnections: number;
  idleTimeoutMs: number;
  maxDurationMs: number;
  lookup: Lookup;
  connect: Connect;
  onDecision: (decision: BrowserEgressDecision) => void;
}

const DEFAULTS: BrowserEgressOptions = {
  ports: [443],
  maxConnections: 256,
  idleTimeoutMs: 60_000,
  maxDurationMs: 5 * 60_000,
  lookup: systemLookup,
  connect: directConnect,
  onDecision: () => undefined,
};

const HEADERS_TIMEOUT_MS = 10_000;

export class BrowserEgressProxy {
  private readonly options: BrowserEgressOptions;
  private open = 0;

  constructor(options: Partial<BrowserEgressOptions> = {}) {
    this.options = { ...DEFAULTS, ...options };
  }

  createServer(): http.Server {
    const server = http.createServer((req, res) => this.handleHttp(req, res));
    server.on("connect", (req, socket: Socket, head) => {
      // A failure while serving one tunnel must not take the proxy down.
      this.handleConnect(req, socket, head).catch(() => socket.destroy());
    });
    // Backstop for clients that connect and never send a request.
    server.maxConnections = this.options.maxConnections * 2;
    server.headersTimeout = HEADERS_TIMEOUT_MS;
    return server;
  }

  /** The address to dial for `host:port`, or why it is refused. */
  private async check(host: string, port: number): Promise<CheckedAddress> {
    if (!this.options.ports.includes(port)) return { denied: "port not allowed" };
    const literal = host.replace(/^\[|\]$/g, "");
    if (isIP(literal) !== 0) {
      return isBlockedAddress(literal)
        ? { denied: "non-public address", detail: literal }
        : { address: literal };
    }
    const name = host.toLowerCase().replace(/\.$/, "");
    if (!validHost(name)) return { denied: "not a valid host name" };
    return resolvePublicAddress(name, this.options.lookup);
  }

  private async handleConnect(req: IncomingMessage, client: Socket, head: Buffer): Promise<void> {
    client.on("error", () => client.destroy());
    const target = /^(.+):(\d{1,5})$/.exec(req.url ?? "");
    if (!target) {
      client.end("HTTP/1.1 400 Bad Request\r\n\r\n");
      return;
    }
    const host = target[1];
    const port = Number(target[2]);
    if (this.open >= this.options.maxConnections) {
      this.options.onDecision({ allowed: false, host, port, reason: "too many connections" });
      client.end("HTTP/1.1 503 Service Unavailable\r\n\r\n");
      return;
    }
    // Counted from before the name lookup, and released however the tunnel ends.
    this.open++;
    client.once("close", () => this.open--);
    const checked = await this.check(host, port);
    if ("denied" in checked) {
      const { denied: reason, detail } = checked;
      this.options.onDecision({ allowed: false, host, port, reason, detail });
      client.end(`HTTP/1.1 403 Forbidden\r\n\r\n${reason}`);
      return;
    }
    if (client.destroyed) return;
    this.options.onDecision({ allowed: true, host, port });
    openTunnel(client, head, this.options.connect(checked.address, port), this.options);
  }

  private handleHttp(req: IncomingMessage, res: ServerResponse): void {
    if (req.method === "GET" && req.url === PROXY_CHECK_URL) {
      res.writeHead(200, { "content-type": "text/html" }).end(PROXY_CHECK_BODY);
      return;
    }
    let host = "";
    let port = 80;
    try {
      const url = new URL(req.url ?? "");
      host = url.hostname;
      port = url.port ? Number(url.port) : 80;
    } catch {
      // Not a proxy request; refused below like any other.
    }
    this.options.onDecision({ allowed: false, host, port, reason: "plain http is not proxied" });
    res.writeHead(403, { "content-type": "text/plain" }).end("plain http is not proxied");
  }
}
