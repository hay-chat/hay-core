/**
 * The browser egress proxy tunnels only to public addresses it resolved and
 * checked itself, on allowed ports, within its limits.
 */
import { afterEach, describe, expect, it } from "@jest/globals";
import http from "http";
import net, { type AddressInfo } from "net";
import {
  BrowserEgressProxy,
  PROXY_CHECK_BODY,
  PROXY_CHECK_URL,
  type BrowserEgressDecision,
  type BrowserEgressOptions,
} from "../../browser-egress/proxy";

const PUBLIC_IP = "93.184.216.34";
const names: Record<string, string[]> = {
  "site.test": [PUBLIC_IP],
  "v6.site.test": ["2606:4700:4700::1111"],
  "private.site.test": ["10.0.0.5"],
  "loopback.site.test": ["127.0.0.1"],
  "metadata.site.test": ["169.254.169.254"],
  "mapped.site.test": ["::ffff:10.0.0.5"],
  "unique-local.site.test": ["fd12:3456::1"],
  "mixed.site.test": [PUBLIC_IP, "192.168.1.10"],
};

const closers: Array<() => void> = [];
afterEach(() => {
  for (const close of closers.splice(0)) close();
});

async function listen(server: net.Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closers.push(() => {
    server.close();
    if (server instanceof http.Server) server.closeAllConnections();
  });
  return (server.address() as AddressInfo).port;
}

interface Harness {
  port: number;
  dialed: string[];
  lookups: string[];
  decisions: BrowserEgressDecision[];
}

/** A proxy whose "internet" is one local echo server, whatever address it dials. */
async function start(options: Partial<BrowserEgressOptions> = {}): Promise<Harness> {
  const sockets = new Set<net.Socket>();
  const echo = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => undefined);
    socket.pipe(socket);
  });
  const echoPort = await listen(echo);
  closers.push(() => sockets.forEach((socket) => socket.destroy()));
  const harness: Harness = { port: 0, dialed: [], lookups: [], decisions: [] };
  const proxy = new BrowserEgressProxy({
    lookup: async (host) => {
      harness.lookups.push(host);
      if (!names[host]) throw new Error("ENOTFOUND");
      return names[host];
    },
    connect: (address, port) => {
      harness.dialed.push(`${address}:${port}`);
      return net.connect({ host: "127.0.0.1", port: echoPort });
    },
    onDecision: (decision) => harness.decisions.push(decision),
    ...options,
  });
  harness.port = await listen(proxy.createServer());
  return harness;
}

interface Tunnel {
  status: number;
  body: string;
  socket: net.Socket | null;
}

function connect(port: number, target: string): Promise<Tunnel> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method: "CONNECT", path: target });
    req.on("connect", (res, socket, head) => {
      const status = res.statusCode ?? 0;
      if (status === 200) {
        closers.push(() => socket.destroy());
        socket.on("error", () => undefined);
        resolve({ status, body: "", socket });
        return;
      }
      let body = head.toString();
      socket.on("data", (chunk: Buffer) => (body += chunk.toString()));
      socket.on("close", () => resolve({ status, body, socket: null }));
    });
    req.on("error", reject);
    req.end();
  });
}

function get(port: number, url: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method: "GET", path: url }, (res) => {
      let body = "";
      res.on("data", (chunk) => (body += chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

function closed(socket: net.Socket): Promise<void> {
  return new Promise((resolve) => socket.once("close", () => resolve()));
}

describe("browser egress proxy: destinations", () => {
  it("tunnels to a public name at the address it checked", async () => {
    const proxy = await start();
    const { status, socket } = await connect(proxy.port, "site.test:443");
    expect(status).toBe(200);
    expect(proxy.dialed).toEqual([`${PUBLIC_IP}:443`]);

    const echoed = new Promise<string>((resolve) =>
      socket!.once("data", (chunk: Buffer) => resolve(chunk.toString())),
    );
    socket!.write("ping");
    await expect(echoed).resolves.toBe("ping");
  });

  it("tunnels to public IP literals and IPv6 names", async () => {
    const proxy = await start();
    expect((await connect(proxy.port, `${PUBLIC_IP}:443`)).status).toBe(200);
    expect((await connect(proxy.port, "[2606:4700:4700::1111]:443")).status).toBe(200);
    expect((await connect(proxy.port, "v6.site.test:443")).status).toBe(200);
    expect(proxy.dialed).toEqual([
      `${PUBLIC_IP}:443`,
      "2606:4700:4700::1111:443",
      "2606:4700:4700::1111:443",
    ]);
  });

  it("refuses IP literals that are not public, without dialing", async () => {
    const proxy = await start();
    for (const host of [
      "127.0.0.1",
      "10.0.0.5",
      "172.16.0.1",
      "192.168.1.1",
      "169.254.169.254",
      "100.64.0.1",
      "0.0.0.0",
      "224.0.0.1",
      "[::1]",
      "[::]",
      "[::ffff:127.0.0.1]",
      "[fd12:3456::1]",
      "[fe80::1]",
      "[ff02::1]",
    ]) {
      expect([host, (await connect(proxy.port, `${host}:443`)).status]).toEqual([host, 403]);
    }
    expect(proxy.dialed).toEqual([]);
    expect(proxy.lookups).toEqual([]);
  });

  it("refuses names that resolve to a non-public address, without dialing", async () => {
    const proxy = await start();
    for (const host of [
      "private.site.test",
      "loopback.site.test",
      "metadata.site.test",
      "mapped.site.test",
      "unique-local.site.test",
      "mixed.site.test",
      "missing.site.test",
    ]) {
      expect([host, (await connect(proxy.port, `${host}:443`)).status]).toEqual([host, 403]);
    }
    expect(proxy.dialed).toEqual([]);
  });

  it("refuses names that are not public DNS names, without resolving them", async () => {
    const proxy = await start();
    for (const host of ["localhost", "server", "postgres", "127.1", "0x7f.1", "site_a.test"]) {
      expect([host, (await connect(proxy.port, `${host}:443`)).status]).toEqual([host, 403]);
    }
    expect(proxy.lookups).toEqual([]);
  });

  it("checks every tunnel on its own, whatever was allowed before", async () => {
    const proxy = await start();
    expect((await connect(proxy.port, "site.test:443")).status).toBe(200);
    // What a redirect or a sub-request to another host looks like to the proxy.
    expect((await connect(proxy.port, "private.site.test:443")).status).toBe(403);
    expect((await connect(proxy.port, "127.0.0.1:443")).status).toBe(403);
    expect(proxy.dialed).toEqual([`${PUBLIC_IP}:443`]);
  });

  it("dials the address it checked when a name's answer changes", async () => {
    const answers = [[PUBLIC_IP], ["10.0.0.5"], ["127.0.0.1"]];
    let lookups = 0;
    const proxy = await start({ lookup: async () => answers[Math.min(lookups++, 2)] });

    expect((await connect(proxy.port, "moving.site.test:443")).status).toBe(200);
    // One lookup per tunnel: the checked answer is the one that was dialed.
    expect(lookups).toBe(1);
    expect((await connect(proxy.port, "moving.site.test:443")).status).toBe(403);
    expect((await connect(proxy.port, "moving.site.test:443")).status).toBe(403);
    expect(proxy.dialed).toEqual([`${PUBLIC_IP}:443`]);
  });

  it("allows only the configured ports (443 by default)", async () => {
    const proxy = await start();
    for (const port of [80, 22, 25, 3001, 5432, 6379, 8443, 9222]) {
      expect([port, (await connect(proxy.port, `site.test:${port}`)).status]).toEqual([port, 403]);
    }
    expect(proxy.lookups).toEqual([]);

    const wider = await start({ ports: [443, 8443] });
    expect((await connect(wider.port, "site.test:8443")).status).toBe(200);
  });

  it("answers a malformed CONNECT target with 400", async () => {
    const proxy = await start();
    expect((await connect(proxy.port, "site.test")).status).toBe(400);
  });
});

describe("browser egress proxy: plain HTTP", () => {
  it("does not forward plain HTTP", async () => {
    const proxy = await start();
    expect((await get(proxy.port, "http://site.test/")).status).toBe(403);
    expect((await get(proxy.port, "http://127.0.0.1:3001/ready")).status).toBe(403);
    expect((await get(proxy.port, "/")).status).toBe(403);
    expect(proxy.dialed).toEqual([]);
    expect(proxy.lookups).toEqual([]);
  });

  it("answers its own check page", async () => {
    const proxy = await start();
    expect(await get(proxy.port, PROXY_CHECK_URL)).toEqual({ status: 200, body: PROXY_CHECK_BODY });
    expect((await get(proxy.port, `${PROXY_CHECK_URL}/other`)).status).toBe(403);
  });
});

describe("browser egress proxy: what it reports", () => {
  it("reports refusals with host, port and reason, never a path or query", async () => {
    const proxy = await start();
    await get(proxy.port, "http://site.test/reset?token=secret-value");
    await connect(proxy.port, "private.site.test:443");
    await connect(proxy.port, "site.test:22");

    expect(proxy.decisions).toEqual([
      { allowed: false, host: "site.test", port: 80, reason: "plain http is not proxied" },
      {
        allowed: false,
        host: "private.site.test",
        port: 443,
        reason: "resolves to a non-public address",
        detail: "10.0.0.5",
      },
      { allowed: false, host: "site.test", port: 22, reason: "port not allowed" },
    ]);
    expect(JSON.stringify(proxy.decisions)).not.toContain("secret-value");
  });

  it("tells the client why, but not which address a refused name resolved to", async () => {
    const proxy = await start();
    const { status, body } = await connect(proxy.port, "private.site.test:443");
    expect({ status, body }).toEqual({ status: 403, body: "resolves to a non-public address" });
  });
});

describe("browser egress proxy: limits", () => {
  it("closes a tunnel that goes idle", async () => {
    const proxy = await start({ idleTimeoutMs: 100 });
    const { socket } = await connect(proxy.port, "site.test:443");
    const started = Date.now();
    await closed(socket!);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("closes a tunnel that outlives the maximum duration, even while busy", async () => {
    const proxy = await start({ idleTimeoutMs: 5000, maxDurationMs: 300 });
    const { socket } = await connect(proxy.port, "site.test:443");
    socket!.on("data", () => undefined);
    const busy = setInterval(() => socket!.write("x"), 20);
    const started = Date.now();
    try {
      await closed(socket!);
    } finally {
      clearInterval(busy);
    }
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("refuses tunnels past the connection cap and frees a slot when one closes", async () => {
    const proxy = await start({ maxConnections: 2 });
    const first = await connect(proxy.port, "site.test:443");
    await connect(proxy.port, "site.test:443");
    expect((await connect(proxy.port, "site.test:443")).status).toBe(503);
    expect(proxy.decisions[proxy.decisions.length - 1]).toMatchObject({
      allowed: false,
      reason: "too many connections",
    });

    first.socket!.destroy();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect((await connect(proxy.port, "site.test:443")).status).toBe(200);
  });

  it("counts tunnels still waiting for their name lookup against the cap", async () => {
    let release: (addresses: string[]) => void = () => undefined;
    const proxy = await start({
      maxConnections: 1,
      lookup: () => new Promise<string[]>((resolve) => (release = resolve)),
    });
    const waiting = connect(proxy.port, "site.test:443");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect((await connect(proxy.port, "site.test:443")).status).toBe(503);
    release([PUBLIC_IP]);
    expect((await waiting).status).toBe(200);
  });
});
