import { afterAll, beforeAll, describe, expect, it } from "@jest/globals";
import http from "http";
import net, { type AddressInfo } from "net";
import { EgressProxy } from "../../plugin-host/egress-proxy";

const PUBLIC_IP = "93.184.216.34";
const TOKEN = "a".repeat(32);
const OTHER_TOKEN = "b".repeat(32);

const names: Record<string, string[]> = {
  "api.allowed.test": [PUBLIC_IP],
  "internal.allowed.test": ["10.0.0.5"],
  "loopback.allowed.test": ["127.0.0.1"],
  "mapped.allowed.test": ["::ffff:10.0.0.5"],
  "mixed.allowed.test": [PUBLIC_IP, "169.254.169.254"],
  "metadata.allowed.test": ["169.254.169.254"],
  "other.test": [PUBLIC_IP],
};

describe("egress proxy", () => {
  let upstream: http.Server;
  let upstreamPort: number;
  let proxy: EgressProxy;
  let proxyServer: http.Server;
  let proxyPort: number;
  const dialed: string[] = [];

  beforeAll(async () => {
    upstream = http.createServer((_req, res) => res.end("from upstream"));
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    upstreamPort = (upstream.address() as AddressInfo).port;

    proxy = new EgressProxy(
      { maxConnectionsPerWorker: 4, idleTimeoutMs: 5000, maxDurationMs: 10_000 },
      async (host) => {
        if (!names[host]) throw new Error("ENOTFOUND");
        return names[host];
      },
      // Stands in for the internet: whatever address the proxy validated, reach the local stub.
      (address) => {
        dialed.push(address);
        return net.connect({ host: "127.0.0.1", port: upstreamPort });
      },
    );
    proxy.grant(TOKEN, {
      pluginId: "demo",
      orgId: "org-1",
      allow: [
        "api.allowed.test",
        "internal.allowed.test",
        "loopback.allowed.test",
        "mapped.allowed.test",
        "mixed.allowed.test",
        "metadata.allowed.test",
        "*.wild.test",
      ],
    });
    proxy.grant(OTHER_TOKEN, { pluginId: "other", orgId: "org-2", allow: ["other.test"] });
    proxyServer = proxy.createServer();
    await new Promise<void>((resolve) => proxyServer.listen(0, "127.0.0.1", resolve));
    proxyPort = (proxyServer.address() as AddressInfo).port;
  });

  afterAll(async () => {
    proxyServer.close();
    upstream.close();
  });

  function connect(target: string, token: string | null = TOKEN): Promise<number> {
    return new Promise((resolve, reject) => {
      const headers: Record<string, string> = {};
      if (token)
        headers["proxy-authorization"] = `Basic ${Buffer.from(`hay:${token}`).toString("base64")}`;
      const req = http.request({
        host: "127.0.0.1",
        port: proxyPort,
        method: "CONNECT",
        path: target,
        headers,
      });
      req.on("connect", (res, socket) => {
        socket.destroy();
        resolve(res.statusCode ?? 0);
      });
      req.on("response", (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on("error", reject);
      req.end();
    });
  }

  function get(
    url: string,
    token: string | null = TOKEN,
  ): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
      const headers: Record<string, string> = {};
      if (token)
        headers["proxy-authorization"] = `Basic ${Buffer.from(`hay:${token}`).toString("base64")}`;
      const req = http.request(
        { host: "127.0.0.1", port: proxyPort, method: "GET", path: url, headers },
        (res) => {
          let body = "";
          res.on("data", (chunk) => (body += chunk));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
        },
      );
      req.on("error", reject);
      req.end();
    });
  }

  it("tunnels to a declared host and connects to the address it validated", async () => {
    dialed.length = 0;
    expect(await connect("api.allowed.test:443")).toBe(200);
    expect(dialed).toEqual([PUBLIC_IP]);
  });

  it("forwards plain HTTP to a declared host", async () => {
    const response = await get("http://api.allowed.test:443/x");
    expect(response).toEqual({ status: 200, body: "from upstream" });
  });

  it("refuses a worker with no token or an unknown one", async () => {
    expect(await connect("api.allowed.test:443", null)).toBe(403);
    expect(await connect("api.allowed.test:443", "c".repeat(32))).toBe(403);
  });

  it("refuses hosts the plugin did not declare, and other plugins' hosts", async () => {
    expect(await connect("other.test:443")).toBe(403);
    expect(await connect("example.com:443")).toBe(403);
    expect(await connect("api.allowed.test:22")).toBe(403);
    expect((await get("http://example.com/")).status).toBe(403);
  });

  it("refuses IP literals, even for an allowed address", async () => {
    expect(await connect(`${PUBLIC_IP}:443`)).toBe(403);
    expect(await connect("127.0.0.1:443")).toBe(403);
    expect(await connect("[::1]:443")).toBe(403);
  });

  it("refuses declared names that resolve to internal addresses, without dialing", async () => {
    dialed.length = 0;
    for (const host of [
      "internal.allowed.test",
      "loopback.allowed.test",
      "mapped.allowed.test",
      "mixed.allowed.test",
      "metadata.allowed.test",
    ]) {
      expect([host, await connect(`${host}:443`)]).toEqual([host, 403]);
    }
    expect(dialed).toEqual([]);
  });

  it("does not tell the worker which address a refused name resolved to", async () => {
    const response = await get("http://internal.allowed.test:443/");
    expect(response).toEqual({ status: 403, body: "resolves to a non-public address" });
  });

  it("refuses names that do not resolve", async () => {
    expect(await connect("nothing.wild.test:443")).toBe(403);
  });

  it("stops granting a revoked worker", async () => {
    proxy.revoke(OTHER_TOKEN);
    expect(await connect("other.test:443", OTHER_TOKEN)).toBe(403);
  });
});

describe("egress proxy connection reuse", () => {
  it("sends each request to the address checked for its own host and worker", async () => {
    const upstream = http.createServer((_req, res) => res.end("ok"));
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const upstreamPort = (upstream.address() as AddressInfo).port;
    const dialed: string[] = [];
    const proxy = new EgressProxy(
      { maxConnectionsPerWorker: 4, idleTimeoutMs: 5000, maxDurationMs: 10_000 },
      async (host) => [host === "one.test" ? "93.184.216.34" : "93.184.216.35"],
      (address) => {
        dialed.push(address);
        return net.connect({ host: "127.0.0.1", port: upstreamPort });
      },
    );
    proxy.grant("1".repeat(32), { pluginId: "p1", orgId: "o1", allow: ["one.test:80"] });
    proxy.grant("2".repeat(32), { pluginId: "p2", orgId: "o2", allow: ["two.test:80"] });
    const server = proxy.createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const proxyPort = (server.address() as AddressInfo).port;
    const fetchVia = (token: string, url: string): Promise<number> =>
      new Promise((resolve, reject) => {
        const req = http.request(
          {
            host: "127.0.0.1",
            port: proxyPort,
            path: url,
            headers: {
              "proxy-authorization": `Basic ${Buffer.from(`hay:${token}`).toString("base64")}`,
            },
          },
          (res) => {
            res.resume();
            res.on("end", () => resolve(res.statusCode ?? 0));
          },
        );
        req.on("error", reject);
        req.end();
      });
    try {
      expect(await fetchVia("1".repeat(32), "http://one.test/")).toBe(200);
      expect(await fetchVia("2".repeat(32), "http://two.test/")).toBe(200);
      expect(dialed).toEqual(["93.184.216.34", "93.184.216.35"]);
    } finally {
      server.close();
      upstream.close();
    }
  });

  it("refuses a host name that is only digits or a number", async () => {
    const proxy = new EgressProxy(undefined, async () => ["93.184.216.34"]);
    proxy.grant("3".repeat(32), { pluginId: "p3", orgId: "o3", allow: ["127.1", "0x7f.1"] });
    const server = proxy.createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const proxyPort = (server.address() as AddressInfo).port;
    try {
      for (const target of ["127.1:443", "0x7f.1:443"]) {
        const status = await new Promise<number>((resolve, reject) => {
          const req = http.request({
            host: "127.0.0.1",
            port: proxyPort,
            method: "CONNECT",
            path: target,
            headers: {
              "proxy-authorization": `Basic ${Buffer.from(`hay:${"3".repeat(32)}`).toString("base64")}`,
            },
          });
          req.on("connect", (res, socket) => (socket.destroy(), resolve(res.statusCode ?? 0)));
          req.on("response", (res) => (res.resume(), resolve(res.statusCode ?? 0)));
          req.on("error", reject);
          req.end();
        });
        expect([target, status]).toEqual([target, 403]);
      }
    } finally {
      server.close();
    }
  });
});

describe("egress proxy resilience", () => {
  const token = "4".repeat(32);
  const authorization = `Basic ${Buffer.from(`hay:${token}`).toString("base64")}`;

  async function listen(server: net.Server): Promise<number> {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return (server.address() as AddressInfo).port;
  }

  const fetchStatus = (port: number, url: string): Promise<number> =>
    new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port,
          path: url,
          headers: { "proxy-authorization": authorization },
        },
        (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode ?? 0));
        },
      );
      req.on("error", reject);
      req.end();
    });

  it("answers 502 to an upstream status it cannot relay, and keeps serving", async () => {
    const upstream = net.createServer((socket) => {
      socket.once("data", () =>
        socket.end("HTTP/1.1 099 x\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"),
      );
    });
    const upstreamPort = await listen(upstream);
    const proxy = new EgressProxy(
      { maxConnectionsPerWorker: 1, idleTimeoutMs: 5000, maxDurationMs: 10_000 },
      async () => [PUBLIC_IP],
      () => net.connect({ host: "127.0.0.1", port: upstreamPort }),
    );
    proxy.grant(token, { pluginId: "p4", orgId: "o4", allow: ["one.test:80"] });
    const server = proxy.createServer();
    const port = await listen(server);
    try {
      expect(await fetchStatus(port, "http://one.test/")).toBe(502);
      // The only connection slot was released.
      expect(await fetchStatus(port, "http://one.test/")).toBe(502);
    } finally {
      server.close();
      upstream.close();
    }
  });

  it("counts pending name lookups against the worker's connection limit", async () => {
    const pending: Array<(error: Error) => void> = [];
    const proxy = new EgressProxy(
      { maxConnectionsPerWorker: 2, idleTimeoutMs: 5000, maxDurationMs: 10_000 },
      () => new Promise<string[]>((_resolve, reject) => pending.push(reject)),
    );
    proxy.grant(token, { pluginId: "p4", orgId: "o4", allow: ["one.test:80"] });
    const server = proxy.createServer();
    const port = await listen(server);
    try {
      const waiting = [1, 2].map(() => fetchStatus(port, "http://one.test/"));
      while (pending.length < 2) await new Promise((resolve) => setTimeout(resolve, 10));
      const extra = fetchStatus(port, "http://one.test/").catch(() => 0);
      const timeout = new Promise<string>((resolve) => setTimeout(() => resolve("waiting"), 1000));
      expect(await Promise.race([extra, timeout])).toBe(403);
      expect(pending).toHaveLength(2);
      for (const reject of pending) reject(new Error("ENOTFOUND"));
      await Promise.all(waiting);
    } finally {
      for (const reject of pending) reject(new Error("ENOTFOUND"));
      server.closeAllConnections();
      server.close();
    }
  });

  it("bounds the listener's connections and header time", () => {
    const server = new EgressProxy().createServer();
    expect(server.maxConnections).toBe(1024);
    expect(server.headersTimeout).toBe(10_000);
  });
});
