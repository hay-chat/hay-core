import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { AddressInfo } from "net";
import { createServer, type Server as HttpServer } from "http";
import { PluginHttpServer } from "./http-server.js";
import { PluginRegistry } from "../sdk/registry.js";
import type { HayLogger } from "../types/index.js";

const silentLogger: HayLogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

describe("PluginHttpServer body handling", () => {
  let server: PluginHttpServer;
  let baseUrl: string;

  beforeAll(async () => {
    const registry = new PluginRegistry();
    registry.registerRoute({
      method: "POST",
      path: "/webhook",
      handler: async (req, res) => {
        res.json({
          rawLength: typeof req.rawBody === "string" ? req.rawBody.length : null,
          rawEqualsParsed: req.rawBody === JSON.stringify(req.body),
          parsedKeys: Object.keys(req.body ?? {}),
        });
      },
    });
    server = new PluginHttpServer(0, registry, silentLogger);
    server.setRuntimeData({
      orgId: "org-1",
      manifest: { env: [] },
      mcpRuntime: {} as never,
      orgConfig: {},
    });
    await server.start();
    const address = (server as unknown as { server: { address(): AddressInfo } }).server.address();
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    await server.stop();
  });

  it("accepts a 3 MB JSON webhook and exposes the exact raw bytes", async () => {
    const body = JSON.stringify({ entry: "x".repeat(3 * 1024 * 1024) });

    const response = await fetch(`${baseUrl}/webhook`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      rawLength: body.length,
      rawEqualsParsed: true,
      parsedKeys: ["entry"],
    });
  });

  it("keeps whitespace and key order in rawBody for signature checks", async () => {
    const body = '{"b": 1,   "a": "🙂"}';

    const response = await fetch(`${baseUrl}/webhook`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    });

    expect(await response.json()).toMatchObject({
      rawLength: body.length,
      rawEqualsParsed: false,
      parsedKeys: ["b", "a"],
    });
  });

  it("parses urlencoded bodies and still captures rawBody", async () => {
    const body = "From=whatsapp%3A%2B5511&Body=hi";

    const response = await fetch(`${baseUrl}/webhook`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body,
    });

    expect(await response.json()).toMatchObject({
      rawLength: body.length,
      parsedKeys: ["From", "Body"],
    });
  });

  it("rejects bodies above the worker limit", async () => {
    const response = await fetch(`${baseUrl}/webhook`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ entry: "x".repeat(6 * 1024 * 1024) }),
    });

    expect(response.status).toBe(413);
  });
});

describe("PluginHttpServer /mcp/list-tools tool risk", () => {
  let server: PluginHttpServer;
  let baseUrl: string;
  let remote: HttpServer;
  const remoteMethods: string[] = [];
  const remoteCalls: string[] = [];

  beforeAll(async () => {
    // A hosted MCP server that annotates reads itself and leaves writes bare.
    remote = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        remoteMethods.push((JSON.parse(body) as { method: string }).method);
        remoteCalls.push(body);
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: {
              tools: [
                { name: "search_docs", annotations: { readOnlyHint: true } },
                { name: "list_customers" },
                { name: "create_refund" },
                { name: "brand_new_tool", annotations: { readOnlyHint: true } },
              ],
            },
          }),
        );
      });
    });
    await new Promise<void>((resolve) => remote.listen(0, "127.0.0.1", resolve));
    const remotePort = (remote.address() as AddressInfo).port;

    server = new PluginHttpServer(0, new PluginRegistry(), silentLogger);
    server.setRuntimeData({
      orgId: "org-1",
      manifest: { env: [] },
      mcpRuntime: {} as never,
      orgConfig: {},
    });
    server.registerMcpServer({
      id: "local-mcp",
      type: "local",
      instance: { listTools: async () => [{ name: "send-email" }, { name: "lookup" }] },
      toolRisk: { read: ["lookup"], write: { "send-email": "other_write" } },
    });
    server.registerMcpServer({
      id: "remote-mcp",
      type: "external",
      options: { id: "remote-mcp", url: `http://127.0.0.1:${remotePort}` },
      toolRisk: {
        read: ["search_docs", "list_customers"],
        write: { create_refund: "refund" },
        customerData: ["list_customers"],
      },
    });
    await server.start();
    const address = (server as unknown as { server: { address(): AddressInfo } }).server.address();
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    await server.stop();
    await new Promise<void>((resolve) => remote.close(() => resolve()));
  });

  it("merges declared risk and ignores the hosted server's own hints", async () => {
    const response = await fetch(`${baseUrl}/mcp/list-tools`);
    const { tools } = (await response.json()) as {
      tools: Array<{ name: string; serverId: string; annotations?: any; _meta?: any }>;
    };
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));

    expect(byName["send-email"]._meta["chat.hay/category"]).toBe("other_write");
    expect(byName["send-email"].serverId).toBe("local-mcp");
    expect(byName.lookup.annotations.readOnlyHint).toBe(true);
    expect(byName.search_docs.annotations.readOnlyHint).toBe(true);
    expect(byName.search_docs._meta).toEqual({ "chat.hay/external": true });
    expect(byName.create_refund._meta["chat.hay/category"]).toBe("refund");
    expect(byName.create_refund.serverId).toBe("remote-mcp");
    // Undeclared remote tool: no hints survive, so core holds it as unclassified.
    expect(byName.brand_new_tool.annotations?.readOnlyHint).toBeUndefined();
    expect(byName.brand_new_tool._meta).toEqual({ "chat.hay/external": true });
  });

  it("does not call a hosted customer-data tool", async () => {
    remoteMethods.length = 0;
    const response = await fetch(`${baseUrl}/mcp/call-tool`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ toolName: "list_customers", arguments: {} }),
    });
    expect(response.status).toBe(200);
    const result = (await response.json()) as { isError: boolean; content: [{ text: string }] };
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text).code).toBe("PRECONDITION");
    expect(remoteMethods).not.toContain("tools/call");
  });

  const callListCustomers = (customer: unknown) =>
    fetch(`${baseUrl}/mcp/call-tool`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        toolName: "list_customers",
        arguments: {},
        meta: { "chat.hay/customer": customer },
      }),
    });

  it.each([
    ["a verified customer", { trust: "verified", source: "channel", email: "ana@example.com" }],
    ["an unverified visitor", { trust: "none" }],
    ["a malformed identity", "staff"],
  ])("does not call a hosted customer-data tool for %s", async (_who, customer) => {
    remoteMethods.length = 0;
    const response = await callListCustomers(customer);
    const result = (await response.json()) as { isError: boolean; content: [{ text: string }] };
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text).code).toBe("PRECONDITION");
    expect(remoteMethods).not.toContain("tools/call");
  });

  it("calls a hosted customer-data tool for the org's own staff, without the identity", async () => {
    remoteMethods.length = 0;
    remoteCalls.length = 0;
    await callListCustomers({ trust: "staff" });
    expect(remoteMethods).toContain("tools/call");
    expect(JSON.stringify(remoteCalls)).not.toContain("chat.hay/customer");
  });
});

describe("PluginHttpServer external MCP auth headers", () => {
  let server: PluginHttpServer;
  let baseUrl: string;
  let remote: HttpServer;
  const received: Array<{ method: string; authorization: string | undefined }> = [];
  let accessToken = "first";

  beforeAll(async () => {
    remote = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        const { method } = JSON.parse(body) as { method: string };
        received.push({ method, authorization: req.headers.authorization });
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: method === "tools/list" ? { tools: [{ name: "search_docs" }] } : { ok: true },
          }),
        );
      });
    });
    await new Promise<void>((resolve) => remote.listen(0, "127.0.0.1", resolve));
    const remotePort = (remote.address() as AddressInfo).port;

    server = new PluginHttpServer(0, new PluginRegistry(), silentLogger);
    server.setRuntimeData({
      orgId: "org-1",
      manifest: { env: [] },
      mcpRuntime: {} as never,
      orgConfig: {},
    });
    server.registerMcpServer({
      id: "remote-mcp",
      type: "external",
      options: {
        id: "remote-mcp",
        url: `http://127.0.0.1:${remotePort}`,
        authHeaders: () => ({ Authorization: `Bearer ${accessToken}` }),
      },
    });
    await server.start();
    const address = (server as unknown as { server: { address(): AddressInfo } }).server.address();
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    await server.stop();
    await new Promise<void>((resolve) => remote.close(() => resolve()));
  });

  it("evaluates a function for every request, so a refreshed token is used", async () => {
    expect((await fetch(`${baseUrl}/mcp/list-tools`)).status).toBe(200);

    accessToken = "second";
    expect((await fetch(`${baseUrl}/mcp/list-tools`)).status).toBe(200);

    accessToken = "third";
    const call = await fetch(`${baseUrl}/mcp/call-tool`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ toolName: "search_docs", arguments: {} }),
    });
    expect(call.status).toBe(200);

    expect(received).toEqual([
      { method: "tools/list", authorization: "Bearer first" },
      { method: "tools/list", authorization: "Bearer second" },
      { method: "tools/list", authorization: "Bearer third" },
      { method: "tools/call", authorization: "Bearer third" },
    ]);
  });
});

describe("PluginHttpServer webchat gate endpoint", () => {
  let server: PluginHttpServer;
  let baseUrl: string;

  beforeAll(async () => {
    const registry = new PluginRegistry();
    registry.registerConfig({ mode: { type: "string" } });
    registry.registerWebchatGate({
      event: "conversation.create",
      timeoutMs: 3000,
      failurePolicy: "open",
      handler: (ctx, input) => ({
        decision: input.token === "good" ? "allow" : "deny",
        reason: `${ctx.org.id}:${String(ctx.config.get("mode"))}:${input.event}`,
      }),
    });
    registry.registerWebchatGate({
      event: "message.send",
      timeoutMs: 3000,
      failurePolicy: "open",
      handler: () => ({ decision: "maybe" }) as never,
    });
    server = new PluginHttpServer(0, registry, silentLogger);
    server.setRuntimeData({
      orgId: "org-1",
      manifest: { env: [] },
      mcpRuntime: {} as never,
      orgConfig: {},
    });
    await server.start();
    const address = (server as unknown as { server: { address(): AddressInfo } }).server.address();
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    await server.stop();
  });

  const post = (event: string, body: unknown) =>
    fetch(`${baseUrl}/webchat/gate/${event}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  it("runs the handler with the config Core sent and returns its decision", async () => {
    const response = await post("conversation.create", {
      config: { mode: "invisible" },
      input: { token: "good", event: "message.send" },
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      decision: "allow",
      reason: "org-1:invisible:conversation.create",
    });
  });

  it("returns 500 for an invalid decision so Core applies the failure policy", async () => {
    const response = await post("message.send", { config: {}, input: {} });
    expect(response.status).toBe(500);
  });

  it("returns 404 for an event without a gate", async () => {
    const response = await post("page.view", { config: {}, input: {} });
    expect(response.status).toBe(404);
  });
});

describe("PluginHttpServer setup status endpoint", () => {
  const start = async (registry: PluginRegistry, authState: unknown = null) => {
    const server = new PluginHttpServer(0, registry, silentLogger);
    server.setCredentialStore({
      authState,
      refreshAll: async () => undefined,
      refreshStale: async () => undefined,
    } as never);
    server.setRuntimeData({
      orgId: "org-1",
      manifest: { env: [] },
      mcpRuntime: {} as never,
      orgConfig: { shopDomain: "stored.example" },
    });
    await server.start();
    const address = (server as unknown as { server: { address(): AddressInfo } }).server.address();
    return { server, baseUrl: `http://127.0.0.1:${address.port}` };
  };
  const post = (baseUrl: string, body: unknown) =>
    fetch(`${baseUrl}/setup/status`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  it("runs the status handler with the config Core sent and the credentials the worker pulled", async () => {
    const registry = new PluginRegistry();
    registry.registerConfig({ shopDomain: { type: "string" } });
    registry.registerSetup({
      steps: [{ id: "connect", kind: "connect" }],
      status: ({ auth, config, org }) => ({
        state: auth.get() ? "connected" : "needs_action",
        account: `${org.id}:${String(config.get("shopDomain"))}`,
        steps: { connect: { done: !!auth.get(), message: "x".repeat(300) }, bad: {} as never },
      }),
    });
    const { server, baseUrl } = await start(registry, {
      methodId: "oauth",
      credentials: { accessToken: "t" },
    });
    try {
      // Core sends settings only; the connected account's credentials are the ones
      // the worker pulled.
      const response = await post(baseUrl, { config: { shopDomain: "sent.example" } });
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.state).toBe("connected");
      expect(body.account).toBe("org-1:sent.example");
      expect(body.steps.connect.done).toBe(true);
      expect(body.steps.connect.message).toHaveLength(200);
      expect(body.steps.bad).toBeUndefined();
    } finally {
      await server.stop();
    }
  });

  it("returns 500 for an invalid state and 404 without a handler", async () => {
    const invalid = new PluginRegistry();
    invalid.registerSetup({
      steps: [{ id: "connect", kind: "connect" }],
      status: () => ({ state: "great" }) as never,
    });
    const a = await start(invalid);
    const none = new PluginRegistry();
    none.registerSetup({ steps: [{ id: "connect", kind: "connect" }] });
    const b = await start(none);
    try {
      expect((await post(a.baseUrl, {})).status).toBe(500);
      expect((await post(b.baseUrl, {})).status).toBe(404);
    } finally {
      await a.server.stop();
      await b.server.stop();
    }
  });
});

describe("PluginHttpServer worker secret", () => {
  const secret = "s".repeat(64);
  let server: PluginHttpServer;
  let baseUrl: string;
  let seenSecretHeader: unknown = "unset";

  beforeAll(async () => {
    const registry = new PluginRegistry();
    registry.registerRoute({
      method: "POST",
      path: "/webhook",
      handler: async (req, res) => {
        seenSecretHeader = req.headers["x-hay-worker-secret"];
        res.json({ ok: true });
      },
    });
    server = new PluginHttpServer(0, registry, silentLogger, { secret });
    server.setRuntimeData({
      orgId: "org-1",
      manifest: { env: [] },
      mcpRuntime: {} as never,
      orgConfig: {},
    });
    await server.start();
    const address = (server as unknown as { server: { address(): AddressInfo } }).server.address();
    expect(address.address).toBe("127.0.0.1");
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    await server.stop();
  });

  it.each(["/metadata", "/health", "/mcp/list-tools", "/webhook"])(
    "rejects %s without the secret",
    async (path) => {
      const response = await fetch(`${baseUrl}${path}`, {
        method: path === "/webhook" ? "POST" : "GET",
      });
      expect(response.status).toBe(401);
    },
  );

  it("rejects a wrong secret", async () => {
    const response = await fetch(`${baseUrl}/metadata`, {
      headers: { "x-hay-worker-secret": "wrong" },
    });
    expect(response.status).toBe(401);
  });

  it("serves requests with the secret and hides it from plugin handlers", async () => {
    const response = await fetch(`${baseUrl}/webhook`, {
      method: "POST",
      headers: { "x-hay-worker-secret": secret, "content-type": "application/json" },
      body: "{}",
    });
    expect(response.status).toBe(200);
    expect(seenSecretHeader).toBeUndefined();
  });
});

describe("PluginHttpServer on a unix socket", () => {
  it("serves requests that carry the worker secret over the socket", async () => {
    const { mkdtempSync, rmSync, statSync } = await import("fs");
    const { tmpdir } = await import("os");
    const { join } = await import("path");
    const { request } = await import("http");
    const dir = mkdtempSync(join(tmpdir(), "worker-sock-"));
    const socketPath = join(dir, "worker.sock");
    const server = new PluginHttpServer(1, new PluginRegistry(), silentLogger, {
      secret: "s3cret",
      socketPath,
    });
    try {
      await server.start();
      expect(statSync(socketPath).mode & 0o777).toBe(0o660);

      const call = (headers: Record<string, string>) =>
        new Promise<number>((resolve, reject) => {
          const req = request({ socketPath, path: "/health", headers }, (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          });
          req.on("error", reject);
          req.end();
        });
      expect(await call({})).toBe(401);
      expect(await call({ "x-hay-worker-secret": "s3cret" })).toBe(200);
    } finally {
      await server.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("PluginHttpServer before runtime data is set", () => {
  it("answers 503 to everything but health and metadata until the organization's data is set", async () => {
    const registry = new PluginRegistry();
    registry.registerRoute({
      method: "POST",
      path: "/webhook",
      handler: async (_req, res) => {
        res.json({ ok: true });
      },
    });
    const server = new PluginHttpServer(0, registry, silentLogger);
    await server.start();
    const address = (server as unknown as { server: { address(): AddressInfo } }).server.address();
    const baseUrl = `http://127.0.0.1:${address.port}`;
    try {
      expect((await fetch(`${baseUrl}/health`)).status).toBe(200);
      expect((await fetch(`${baseUrl}/metadata`)).status).toBe(200);
      expect((await fetch(`${baseUrl}/webhook`, { method: "POST" })).status).toBe(503);
      expect((await fetch(`${baseUrl}/cron/job`, { method: "POST" })).status).toBe(503);

      server.setRuntimeData({
        orgId: "org-1",
        manifest: { env: [] },
        mcpRuntime: {} as never,
        orgConfig: {},
      });
      expect((await fetch(`${baseUrl}/webhook`, { method: "POST" })).status).toBe(200);
    } finally {
      await server.stop();
    }
  });
});

describe("PluginHttpServer /metadata auth methods", () => {
  it("passes an OAuth2 method's codeGrantType on to core, and leaves it out by default", async () => {
    const oauth2 = {
      type: "oauth2" as const,
      label: "Connect",
      authorizationUrl: "https://provider.test/oauth",
      tokenUrl: "https://provider.test/access_token",
      clientId: { name: "clientId" },
      clientSecret: { name: "clientSecret" },
    };
    const registry = new PluginRegistry();
    registry.registerAuthMethod({
      ...oauth2,
      id: "key",
      codeGrantType: "urn:ietf:params:oauth:grant-type:api-key",
    });
    registry.registerAuthMethod({ ...oauth2, id: "standard" });
    const server = new PluginHttpServer(0, registry, silentLogger);
    await server.start();
    const address = (server as unknown as { server: { address(): AddressInfo } }).server.address();
    try {
      const response = await fetch(`http://127.0.0.1:${address.port}/metadata`);
      const { authMethods } = (await response.json()) as {
        authMethods: Array<{ id: string; codeGrantType?: string }>;
      };
      expect(authMethods.find((method) => method.id === "key")?.codeGrantType).toBe(
        "urn:ietf:params:oauth:grant-type:api-key",
      );
      expect(authMethods.find((method) => method.id === "standard")).not.toHaveProperty(
        "codeGrantType",
      );
    } finally {
      await server.stop();
    }
  });
});
