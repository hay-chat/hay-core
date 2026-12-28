/**
 * Hay Plugin SDK - HTTP Server
 *
 * Internal HTTP server for plugin workers with /metadata endpoint
 * and plugin-registered routes.
 *
 * @module @hay/plugin-sdk/runner/http-server
 */

import express, { type Express, type NextFunction, type Request, type Response } from "express";
import type { Server } from "http";
import { chmodSync, rmSync } from "fs";
import { createHash, timingSafeEqual } from "crypto";
import type {
  ExternalMcpOptions,
  HayLogger,
  HayMcpRuntimeAPI,
  ToolRiskSpec,
  WebchatGateEvent,
  SetupState,
} from "../types/index.js";
import { PluginRegistry } from "../sdk/registry.js";
import type { HayPluginDefinition } from "../types/plugin.js";
import {
  executeOnValidateAuth,
  executeOnConfigUpdate,
  executeOnDisable,
  executeOnConnected,
} from "./hook-executor.js";
import { createConfigRuntimeAPI } from "../sdk/config-runtime.js";
import { createAuthRuntimeAPI } from "../sdk/auth-runtime.js";
import { createCronAuthAPI } from "../sdk/cron-runtime.js";
import type { CredentialStore } from "../sdk/credential-store.js";
import {
  externalCustomerDataRefusal,
  withExternalToolRisk,
  withToolRisk,
} from "../sdk/tool-risk.js";

/**
 * Plugin HTTP server instance.
 *
 * Wraps Express server with plugin-specific functionality.
 */
// Track registered MCP servers
interface RegisteredMcpServer {
  id: string;
  type: "local" | "external";
  instance?: any; // McpServerInstance for local servers
  options?: any; // ExternalMcpOptions for external servers
  toolRisk?: ToolRiskSpec; // Plugin-declared risk, merged into tools/list
}

export const WORKER_BODY_LIMIT = "5mb";

/** Header carrying the per-worker secret core minted for this worker (HAY_WORKER_SECRET). */
export const WORKER_SECRET_HEADER = "x-hay-worker-secret";

/** Interface the worker listens on: core is the only caller, over loopback. */
export const WORKER_LISTEN_HOST = "127.0.0.1";

function secretsMatch(provided: string, expected: string): boolean {
  // Hash both sides so the comparison is constant-time regardless of length.
  const a = createHash("sha256").update(provided).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

function captureRawBody(req: Request, _res: Response, buf: Buffer): void {
  if (buf?.length) {
    (req as Request & { rawBody?: string }).rawBody = buf.toString("utf8");
  }
}

/**
 * The auth headers for one request to an external MCP server. A plugin passes
 * a function when they can change while the worker runs (OAuth access tokens).
 */
function resolveAuthHeaders(options: ExternalMcpOptions): Record<string, string> {
  const { authHeaders } = options;
  return (typeof authHeaders === "function" ? authHeaders() : authHeaders) ?? {};
}

const SETUP_STATES: SetupState[] = ["not_set_up", "needs_action", "connected", "error"];

export class PluginHttpServer {
  private app: Express;
  private server: Server | null = null;
  private port: number;
  private socketPath: string | undefined;
  private logger: HayLogger;
  private registry: PluginRegistry;
  private plugin: HayPluginDefinition | null = null;
  private orgId: string | null = null;
  private manifest: any | null = null; // Plugin manifest for runtime API creation
  private orgConfig: Record<string, any> | null = null;

  // Track MCP servers registered via mcp.startLocal() or mcp.startExternal()
  private mcpServers: Map<string, RegisteredMcpServer> = new Map();

  /**
   * @param options.secret - When set, every request must carry it in
   *   {@link WORKER_SECRET_HEADER}. The runner always sets it in production.
   * @param options.socketPath - Listen on this unix socket instead of loopback
   *   TCP. Isolated workers have no network, so core reaches them this way.
   */
  constructor(
    port: number,
    registry: PluginRegistry,
    logger: HayLogger,
    options: { secret?: string; socketPath?: string } = {},
  ) {
    this.port = port;
    this.socketPath = options.socketPath;
    this.logger = logger;
    this.registry = registry;
    this.app = express();

    if (options.secret) {
      this.app.use(this.requireWorkerSecret(options.secret));
    }

    // Middleware. Core forwards provider webhooks byte-for-byte (Meta payloads
    // reach 3 MB), and plugins verifying HMAC signatures need the exact bytes,
    // which `verify` exposes as `req.rawBody`.
    this.app.use(express.json({ limit: WORKER_BODY_LIMIT, verify: captureRawBody }));
    this.app.use(
      express.urlencoded({ extended: true, limit: WORKER_BODY_LIMIT, verify: captureRawBody }),
    );

    // Setup routes
    this.app.use(this.requireRuntimeData());
    this.app.use(this.refreshCredentials());
    this.setupHealthEndpoint();
    this.setupMetadataEndpoint();
    this.setupLifecycleEndpoints();
    this.setupCronEndpoint();
    this.setupWebchatGateEndpoint();
    this.setupStatusEndpoint();
    this.setupMcpEndpoints();
    this.setupPluginRoutes();
    this.setupErrorHandler();
  }

  /**
   * Reject any request that does not carry this worker's secret. The header is
   * removed once checked so plugin route handlers never see it.
   */
  private requireWorkerSecret(secret: string) {
    return (req: Request, res: Response, next: NextFunction): void => {
      const provided = req.headers[WORKER_SECRET_HEADER];
      if (typeof provided !== "string" || !secretsMatch(provided, secret)) {
        res.status(401).json({ error: "Unauthorized" });
        return;
      }
      delete req.headers[WORKER_SECRET_HEADER];
      next();
    };
  }

  /**
   * Set the plugin definition (needed for hook execution).
   *
   * @param plugin - Plugin definition
   */
  setPlugin(plugin: HayPluginDefinition): void {
    this.plugin = plugin;
  }

  /** Where this worker keeps the secrets it pulled from core. */
  private credentials: CredentialStore | null = null;

  setCredentialStore(store: CredentialStore): void {
    this.credentials = store;
  }

  /**
   * Until the organization's runtime data has been set, the worker has no
   * config or credentials: answer 503 (core retries) instead of running a
   * request with an empty configuration. Health and metadata stay available.
   */
  private requireRuntimeData() {
    return (req: Request, res: Response, next: NextFunction): void => {
      if (this.orgId === null && req.path !== "/health" && req.path !== "/metadata") {
        res.setHeader("Retry-After", "1");
        res.status(503).json({ error: "Worker is still starting" });
        return;
      }
      next();
    };
  }

  /**
   * Before a request is handled, pull the credentials that are about to expire. A
   * request that follows a change core made to the stored credentials (an account
   * just connected, a scheduled run) pulls all of them.
   */
  private refreshCredentials() {
    return async (req: Request, _res: Response, next: NextFunction): Promise<void> => {
      const store = this.credentials;
      if (store && req.path !== "/health" && req.path !== "/metadata") {
        const afterCoreChange =
          req.path === "/on-connected" ||
          req.path.startsWith("/cron/") ||
          req.path === "/setup/status";
        try {
          if (afterCoreChange) await store.refreshAll();
          else await store.refreshStale();
        } catch (error) {
          this.logger.warn("Could not pull credentials for a request", {
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      next();
    };
  }

  /**
   * Set runtime data (needed for context creation in endpoints).
   *
   * @param data - Runtime data
   */
  setRuntimeData(data: {
    orgId: string;
    manifest: any;
    mcpRuntime: HayMcpRuntimeAPI;
    orgConfig: Record<string, any>;
  }): void {
    this.orgId = data.orgId;
    this.manifest = data.manifest;
    this.orgConfig = data.orgConfig;
    // Note: mcpRuntime is passed but not stored - MCP servers are tracked via
    // the registerMcpServer() callback instead
  }

  /**
   * Register an MCP server (called by MCP runtime when plugin calls mcp.startLocal/startExternal)
   *
   * @param server - MCP server metadata
   * @internal
   */
  registerMcpServer(server: RegisteredMcpServer): void {
    this.mcpServers.set(server.id, server);
    this.logger.debug(`Registered MCP server: ${server.id} (${server.type})`);
  }

  /**
   * Setup the /health endpoint.
   *
   * Lightweight healthcheck endpoint for monitoring worker status.
   * Returns basic worker health information including uptime, MCP server count, etc.
   *
   * This is the standard endpoint for:
   * - Docker HEALTHCHECK directives
   * - Kubernetes readiness/liveness probes
   * - Monitoring systems (Prometheus, Datadog, etc.)
   */
  private setupHealthEndpoint(): void {
    this.app.get("/health", (_req: Request, res: Response) => {
      try {
        const health = {
          status: "healthy",
          uptime: process.uptime(),
          timestamp: new Date().toISOString(),
          pid: process.pid,
          orgId: this.orgId,
          mcpServers: {
            count: this.mcpServers.size,
            servers: Array.from(this.mcpServers.keys()),
          },
          memory: {
            heapUsed: Math.round(process.memoryUsage().heapUsed / 1024 / 1024), // MB
            heapTotal: Math.round(process.memoryUsage().heapTotal / 1024 / 1024), // MB
            rss: Math.round(process.memoryUsage().rss / 1024 / 1024), // MB
          },
        };

        res.status(200).json(health);
        this.logger.debug("Served /health endpoint", { orgId: this.orgId });
      } catch (err) {
        const errorMsg = err instanceof Error ? err.message : String(err);
        this.logger.error("Error serving /health endpoint", { error: errorMsg });
        res.status(503).json({
          status: "unhealthy",
          error: errorMsg,
          timestamp: new Date().toISOString(),
        });
      }
    });
  }

  /**
   * Setup the /metadata endpoint.
   *
   * This endpoint returns:
   * - Config schema
   * - Auth methods registry
   * - UI pages
   * - Route metadata
   * - MCP descriptors (placeholder for now)
   *
   * @see PLUGIN.md Section 3.2 (lines 116-132)
   */
  private setupMetadataEndpoint(): void {
    this.app.get("/metadata", (_req: Request, res: Response) => {
      try {
        const configSchema = this.registry.getConfigSchema();
        const authMethods = this.registry.getAuthMethods();
        const uiPages = this.registry.getUIPages();
        const routes = this.registry.getRoutes();

        // Build metadata response
        const metadata = {
          configSchema,
          authMethods: authMethods.map((method) => {
            // Transform auth methods to metadata format
            if ("configField" in method) {
              // API Key auth
              return {
                type: "apiKey",
                id: method.id,
                label: method.label,
                configField: method.configField,
              };
            } else {
              // OAuth2 auth
              return {
                type: "oauth2",
                id: method.id,
                label: method.label,
                authorizationUrl: method.authorizationUrl,
                tokenUrl: method.tokenUrl,
                scopes: method.scopes || [],
                clientId: method.clientId.name,
                clientSecret: method.clientSecret.name,
                authorizationParams: method.authorizationParams ?? {},
                scopeSeparator: method.scopeSeparator,
                tokenExchange: method.tokenExchange,
                tokenRefresh: method.tokenRefresh,
                connectFlow: method.connectFlow,
                tokenRequestFormat: method.tokenRequestFormat,
                clientIdParam: method.clientIdParam,
                redirectUriTrailingSlash: method.redirectUriTrailingSlash,
                codeParam: method.codeParam,
                tokenResponse: method.tokenResponse,
                refreshTokenUrl: method.refreshTokenUrl,
                tokenEndpointAuth: method.tokenEndpointAuth,
                tokenRequestHeaders: method.tokenRequestHeaders,
                tokenRequestEnvHeaders: method.tokenRequestEnvHeaders,
                tokenHostFromCallbackParam: method.tokenHostFromCallbackParam,
                codeGrantType: method.codeGrantType,
                clientAssertion: method.clientAssertion,
              };
            }
          }),
          pages: uiPages, // UI pages registered via ctx.register.ui.page()
          routes: routes.map((route) => ({
            method: route.method,
            path: route.path,
            public: route.public === true,
          })),
          mcp: {
            local: [], // Populated dynamically when MCPs start
            external: [], // Populated dynamically when MCPs start
          },
          crons: this.registry.getCronJobDescriptors(),
          webhookRouting: this.registry.getWebhookRouting(),
          webchat: this.registry.getWebchatMetadata(),
          setup: this.registry.getSetupMetadata(),
        };

        res.json(metadata);
        this.logger.debug("Served /metadata endpoint");
      } catch (err) {
        const errorMsg = err instanceof Error ? err.message : String(err);
        this.logger.error("Error serving /metadata endpoint", { error: errorMsg });
        res.status(500).json({ error: "Failed to generate metadata" });
      }
    });
  }

  /**
   * Setup lifecycle hook endpoints.
   *
   * These endpoints allow Hay Core to trigger plugin hooks:
   * - POST /validate-auth - Validate auth credentials
   * - POST /config-update - Notify config change
   * - POST /disable - Cleanup before shutdown
   *
   */
  private setupLifecycleEndpoints(): void {
    // POST /validate-auth
    this.app.post("/validate-auth", async (req: Request, res: Response): Promise<void> => {
      try {
        if (!this.plugin) {
          res.status(500).json({
            valid: false,
            error: "Plugin not initialized",
          });
          return;
        }

        if (!this.orgId || !this.manifest || this.orgConfig === null) {
          res.status(400).json({
            valid: false,
            error: "Runtime data not set",
          });
          return;
        }

        const { config, authState } = req.body;

        if (!authState || !authState.methodId || !authState.credentials) {
          res.status(400).json({
            valid: false,
            error: "Invalid auth state format",
          });
          return;
        }

        // Merge config (non-auth fields) with auth credentials for validation
        // This allows onValidateAuth to access ALL fields via ctx.config.get()
        const mergedConfig = {
          ...this.orgConfig, // Existing org config
          ...(config || {}), // New non-auth config fields being validated
          ...authState.credentials, // New auth credentials being validated
        };

        // Create runtime APIs for validation context
        const configAPI = createConfigRuntimeAPI({
          orgConfig: mergedConfig,
          registry: this.registry,
          manifest: { env: this.manifest.env },
          logger: this.logger,
        });

        const authAPI = createAuthRuntimeAPI({
          authState,
          logger: this.logger,
        });

        // Build auth validation context
        const authCtx = {
          org: { id: this.orgId },
          config: configAPI,
          auth: authAPI,
          logger: this.logger,
        };

        // Execute validation hook
        const isValid = await executeOnValidateAuth(this.plugin, authCtx as any, this.logger);

        res.json({ valid: isValid });
        this.logger.debug("Handled /validate-auth", { valid: isValid });
      } catch (err) {
        const errorMsg = err instanceof Error ? err.message : String(err);
        this.logger.error("Error in /validate-auth endpoint", { error: errorMsg });
        res.status(500).json({
          valid: false,
          error: errorMsg,
        });
      }
    });

    // POST /on-connected
    // Fired by Hay Core right after OAuth tokens are stored. Builds the runtime
    // context from the freshly-stored auth state (sent in the body) and runs the
    // plugin's onConnected hook, returning opaque routing keys for Core to persist.
    this.app.post("/on-connected", async (req: Request, res: Response): Promise<void> => {
      try {
        if (!this.plugin) {
          res.status(500).json({ routingKeys: [], error: "Plugin not initialized" });
          return;
        }

        if (!this.orgId || !this.manifest || this.orgConfig === null) {
          res.status(400).json({ routingKeys: [], error: "Runtime data not set" });
          return;
        }

        const { config, extras: rawExtras } = req.body ?? {};
        // The connected account's credentials are the ones this worker pulled from core.
        const authState = this.credentials?.authState;

        if (!authState || !authState.methodId) {
          res.status(400).json({ routingKeys: [], error: "No connected account" });
          return;
        }

        // Untrusted client-supplied values (e.g. Embedded Signup ids). Forward
        // only a plain object; anything else is dropped.
        const extras: Record<string, unknown> | undefined =
          rawExtras && typeof rawExtras === "object" && !Array.isArray(rawExtras)
            ? (rawExtras as Record<string, unknown>)
            : undefined;

        // Merge stored org config with any fresh config + auth credentials so the
        // hook can read everything via ctx.config.get().
        const mergedConfig = {
          ...this.orgConfig,
          ...(config || {}),
          ...authState.credentials,
        };

        const configAPI = createConfigRuntimeAPI({
          orgConfig: mergedConfig,
          registry: this.registry,
          manifest: { env: this.manifest.env },
          logger: this.logger,
        });

        const authAPI = createAuthRuntimeAPI({
          authState,
          logger: this.logger,
        });

        const connectedCtx = {
          org: { id: this.orgId },
          config: configAPI,
          auth: authAPI,
          logger: this.logger,
        };

        const result = await executeOnConnected(
          this.plugin,
          connectedCtx as any,
          this.logger,
          extras,
        );

        res.json({
          routingKeys: result?.routingKeys ?? [],
          account: result?.account,
          credentials: result?.credentials,
        });
        this.logger.debug("Handled /on-connected", {
          routingKeyCount: result?.routingKeys?.length ?? 0,
        });
      } catch (err) {
        const errorMsg = err instanceof Error ? err.message : String(err);
        this.logger.error("Error in /on-connected endpoint", { error: errorMsg });
        res.status(500).json({ routingKeys: [], error: errorMsg });
      }
    });

    // POST /config-update
    this.app.post("/config-update", async (req: Request, res: Response): Promise<void> => {
      try {
        if (!this.plugin) {
          res.status(500).json({
            success: false,
            error: "Plugin not initialized",
          });
          return;
        }

        if (!this.orgId || !this.manifest || this.orgConfig === null) {
          res.status(400).json({
            success: false,
            error: "Runtime data not set",
          });
          return;
        }

        const { config } = req.body;

        if (!config) {
          res.status(400).json({
            success: false,
            error: "Config object required",
          });
          return;
        }

        // Create config runtime API with updated config
        const configAPI = createConfigRuntimeAPI({
          orgConfig: config,
          registry: this.registry,
          manifest: { env: this.manifest.env },
          logger: this.logger,
        });

        // Build config update context
        const configCtx = {
          org: { id: this.orgId },
          config: configAPI,
          logger: this.logger,
        };

        // Execute config update hook
        await executeOnConfigUpdate(this.plugin, configCtx as any, this.logger);

        res.json({ success: true });
        this.logger.debug("Handled /config-update");
      } catch (err) {
        const errorMsg = err instanceof Error ? err.message : String(err);
        this.logger.error("Error in /config-update endpoint", { error: errorMsg });
        res.status(500).json({
          success: false,
          error: errorMsg,
        });
      }
    });

    // POST /disable
    this.app.post("/disable", async (req: Request, res: Response): Promise<void> => {
      try {
        if (!this.plugin) {
          res.status(500).json({
            success: false,
            error: "Plugin not initialized",
          });
          return;
        }

        if (!this.orgId) {
          res.status(400).json({
            success: false,
            error: "Organization ID not set",
          });
          return;
        }

        // Build disable context
        // Core sends `{ reason: "disabled" }` only when the org disables the
        // plugin; every other stop (restart, eviction) sends no body.
        const disableCtx = {
          org: { id: this.orgId },
          reason: req.body?.reason === "disabled" ? "disabled" : "stopped",
          logger: this.logger,
        };

        // Execute disable hook
        await executeOnDisable(this.plugin, disableCtx as any, this.logger);

        res.json({ success: true });
        this.logger.info("Handled /disable, plugin cleanup completed");
      } catch (err) {
        const errorMsg = err instanceof Error ? err.message : String(err);
        this.logger.error("Error in /disable endpoint", { error: errorMsg });
        res.status(500).json({
          success: false,
          error: errorMsg,
        });
      }
    });
  }

  /**
   * Setup the cron execution endpoint.
   *
   * `POST /cron/:name` is invoked by Hay Core's scheduler when a plugin-declared
   * cron job fires. Core sends the current org config + auth state in the body so
   * the handler runs with fresh credentials. If the handler calls
   * `ctx.auth.update()`, the buffered credentials are returned so Core can persist
   * them and restart the worker.
   */
  private setupCronEndpoint(): void {
    this.app.post("/cron/:name", async (req: Request, res: Response): Promise<void> => {
      const jobName = req.params.name;
      try {
        if (!jobName) {
          res.status(400).json({ success: false, error: "Cron job name is required" });
          return;
        }

        const job = this.registry.getCronJob(jobName);
        if (!job) {
          res.status(404).json({ success: false, error: `Cron job not found: ${jobName}` });
          return;
        }

        if (!this.orgId || !this.manifest) {
          res.status(400).json({ success: false, error: "Runtime data not set" });
          return;
        }

        const { config } = req.body ?? {};
        const authState = this.credentials?.authState ?? null;

        // Merge stored org config with any fresh config Core sent for this run.
        const mergedConfig = {
          ...(this.orgConfig ?? {}),
          ...(config ?? {}),
        };

        const configAPI = createConfigRuntimeAPI({
          orgConfig: mergedConfig,
          registry: this.registry,
          manifest: { env: this.manifest.env },
          logger: this.logger,
        });

        const { api: authAPI, getPendingUpdate } = createCronAuthAPI({
          authState,
          logger: this.logger,
        });

        const cronCtx = {
          org: { id: this.orgId },
          config: configAPI,
          auth: authAPI,
          logger: this.logger,
        };

        this.logger.info(`Executing cron job: ${jobName}`);
        await job.handler(cronCtx as any);

        const credentialsUpdated = getPendingUpdate();
        res.json({
          success: true,
          ...(credentialsUpdated ? { credentialsUpdated } : {}),
        });
        this.logger.info(`Cron job completed: ${jobName}`, {
          credentialsUpdated: !!credentialsUpdated,
        });
      } catch (err) {
        const errorMsg = err instanceof Error ? err.message : String(err);
        this.logger.error(`Error in cron job ${jobName}`, { error: errorMsg });
        res.status(500).json({ success: false, error: errorMsg });
      }
    });
  }

  /**
   * Setup the setup-status endpoint (D20 status contract).
   *
   * `POST /setup/status` runs the plugin's `register.setup({ status })` handler
   * with the resolved org config and auth state Core sends (like a cron run).
   * 404 when the plugin declares no status handler. A malformed result is a 500,
   * so Core falls back to judging the status itself.
   */
  private setupStatusEndpoint(): void {
    this.app.post("/setup/status", async (req: Request, res: Response): Promise<void> => {
      try {
        const handler = this.registry.getSetup()?.status;
        if (!handler) {
          res.status(404).json({ error: "Plugin does not report setup status" });
          return;
        }
        if (!this.orgId || !this.manifest) {
          res.status(400).json({ error: "Runtime data not set" });
          return;
        }

        const { config } = req.body ?? {};
        const authState = this.credentials?.authState ?? null;
        const configAPI = createConfigRuntimeAPI({
          orgConfig: { ...(this.orgConfig ?? {}), ...(config ?? {}) },
          registry: this.registry,
          manifest: { env: this.manifest.env },
          logger: this.logger,
        });
        const authAPI = createAuthRuntimeAPI({ authState, logger: this.logger });

        const result = await handler({
          org: { id: this.orgId },
          config: configAPI,
          auth: authAPI,
          logger: this.logger,
        });

        if (!result || !SETUP_STATES.includes(result.state)) {
          res.status(500).json({ error: "Setup status handler returned an invalid state" });
          return;
        }
        const steps: Record<string, { done: boolean; message?: string }> = {};
        for (const [id, step] of Object.entries(result.steps ?? {})) {
          if (!step || typeof step.done !== "boolean") continue;
          steps[id] = {
            done: step.done,
            ...(typeof step.message === "string" ? { message: step.message.slice(0, 200) } : {}),
          };
        }
        res.json({
          state: result.state,
          ...(typeof result.account === "string" ? { account: result.account.slice(0, 200) } : {}),
          steps,
        });
      } catch (err) {
        const errorMsg = err instanceof Error ? err.message : String(err);
        this.logger.error("Error in setup status handler", { error: errorMsg });
        res.status(500).json({ error: errorMsg });
      }
    });
  }

  /**
   * Setup the webchat gate endpoint.
   *
   * `POST /webchat/gate/:event` is invoked synchronously by Hay Core before a
   * widget action. Core sends the resolved org config and the gate input, and
   * enforces the timeout + failure policy on its side. A malformed handler
   * result is reported as an error so Core applies the failure policy.
   */
  private setupWebchatGateEndpoint(): void {
    this.app.post("/webchat/gate/:event", async (req: Request, res: Response): Promise<void> => {
      const event = req.params.event;
      try {
        const gate = this.registry.getWebchatGate(event as WebchatGateEvent);
        if (!gate) {
          res.status(404).json({ error: `Webchat gate not found: ${event}` });
          return;
        }
        if (!this.orgId || !this.manifest) {
          res.status(400).json({ error: "Runtime data not set" });
          return;
        }

        const { config, input } = req.body ?? {};
        const configAPI = createConfigRuntimeAPI({
          orgConfig: { ...(this.orgConfig ?? {}), ...(config ?? {}) },
          registry: this.registry,
          manifest: { env: this.manifest.env },
          logger: this.logger,
        });

        const result = await gate.handler(
          { org: { id: this.orgId }, config: configAPI, logger: this.logger },
          { ...(input ?? {}), event: gate.event },
        );

        if (!result || !["allow", "deny", "flag"].includes(result.decision)) {
          res.status(500).json({ error: "Webchat gate returned an invalid decision" });
          return;
        }
        res.json({
          decision: result.decision,
          ...(typeof result.reason === "string" ? { reason: result.reason.slice(0, 100) } : {}),
        });
      } catch (err) {
        const errorMsg = err instanceof Error ? err.message : String(err);
        this.logger.error(`Error in webchat gate ${event}`, { error: errorMsg });
        res.status(500).json({ error: errorMsg });
      }
    });
  }

  /**
   * Setup MCP proxy endpoints.
   *
   * These endpoints allow Hay Core to interact with MCP servers:
   * - POST /mcp/call-tool - Proxy MCP tool calls
   * - GET /mcp/list-tools - List available MCP tools
   *
   */
  private setupMcpEndpoints(): void {
    // POST /mcp/call-tool
    this.app.post("/mcp/call-tool", async (req: Request, res: Response): Promise<void> => {
      try {
        // `meta` is core-owned call context (the verified customer). Only
        // local servers get it; it is never sent to an external server, where
        // it only decides whether a customer-data lookup may run (staff only).
        const { toolName, arguments: toolArgs, meta } = req.body;

        if (!toolName || typeof toolName !== "string") {
          res.status(400).json({
            error: "Tool name is required and must be a string",
          });
          return;
        }

        this.logger.debug("MCP tool call requested", { toolName });

        // Find which MCP server has this tool
        // First, we need to check all servers to find which one has the tool
        let targetServer: RegisteredMcpServer | null = null;
        let toolServerId: string | null = null;

        // Get list of all tools to find which server owns this tool
        for (const server of this.mcpServers.values()) {
          try {
            let serverTools: any[] = [];

            if (server.type === "local" && server.instance?.listTools) {
              serverTools = await server.instance.listTools();
            } else if (server.type === "external" && server.options) {
              // List tools from external server
              const { url } = server.options;
              const authHeaders = resolveAuthHeaders(server.options);
              const rpcRequest = {
                jsonrpc: "2.0",
                id: 1,
                method: "tools/list",
                params: {},
              };

              const response = await fetch(url, {
                method: "POST",
                headers: {
                  "Content-Type": "application/json",
                  ...authHeaders,
                },
                body: JSON.stringify(rpcRequest),
                signal: AbortSignal.timeout(5000),
              });

              if (response.ok) {
                const rpcResponse: any = await response.json();
                if (rpcResponse.result?.tools) {
                  serverTools = rpcResponse.result.tools;
                }
              }
            }

            // Check if this server has the requested tool
            const hasTool = serverTools.some((t: any) => t.name === toolName);
            if (hasTool) {
              targetServer = server;
              toolServerId = server.id;
              break;
            }
          } catch (err) {
            // Continue checking other servers
            this.logger.debug(`Failed to check server ${server.id} for tool ${toolName}`, {
              error: err,
            });
          }
        }

        if (!targetServer || !toolServerId) {
          res.status(404).json({
            error: `No MCP server found for tool: ${toolName}`,
          });
          return;
        }

        this.logger.debug(`Found tool ${toolName} on server ${toolServerId}`);

        // Call the tool on the appropriate MCP server
        if (targetServer.type === "local" && targetServer.instance?.callTool) {
          // Local MCP server
          try {
            const result = await targetServer.instance.callTool(
              toolName,
              toolArgs || {},
              meta && typeof meta === "object" && !Array.isArray(meta) ? meta : undefined,
            );
            res.json(result);
            this.logger.debug("MCP tool call successful", { toolName, serverId: targetServer.id });
          } catch (toolErr: any) {
            const errorMsg = toolErr instanceof Error ? toolErr.message : String(toolErr);
            this.logger.error("MCP tool execution failed", { toolName, error: errorMsg });
            res.status(500).json({
              error: `Tool execution failed: ${errorMsg}`,
            });
          }
        } else if (targetServer.type === "external" && targetServer.options) {
          const refusal = externalCustomerDataRefusal(toolName, targetServer.toolRisk, meta);
          if (refusal) {
            res.json(refusal);
            return;
          }

          // External MCP server - use JSON-RPC
          try {
            const { url } = targetServer.options;
            const authHeaders = resolveAuthHeaders(targetServer.options);

            // Send JSON-RPC request for tools/call
            const rpcRequest = {
              jsonrpc: "2.0",
              id: 1,
              method: "tools/call",
              params: {
                name: toolName,
                arguments: toolArgs || {},
              },
            };

            this.logger.debug(`Sending JSON-RPC tool call to ${url}`, {
              method: rpcRequest.method,
              toolName,
            });

            const response = await fetch(url, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                ...authHeaders,
              },
              body: JSON.stringify(rpcRequest),
              signal: AbortSignal.timeout(30000), // 30 second timeout for tool execution
            });

            if (!response.ok) {
              // The body may repeat the call's arguments: log its size, not its text.
              const errorText = await response.text();
              this.logger.error(`External MCP server ${targetServer.id} returned error`, {
                status: response.status,
                statusText: response.statusText,
                bodyLength: errorText.length,
              });
              res.status(500).json({
                error: `External MCP server error: HTTP ${response.status}`,
              });
              return;
            }

            const rpcResponse: any = await response.json();
            this.logger.debug(`Received JSON-RPC response from ${targetServer.id}`, {
              hasResult: !!rpcResponse.result,
              hasError: !!rpcResponse.error,
            });

            // Check for JSON-RPC error
            if (rpcResponse.error) {
              // The error may repeat the call's arguments: log its code only.
              this.logger.error("MCP RPC error", { code: rpcResponse.error.code });
              res.status(500).json({
                error: `MCP RPC error: ${rpcResponse.error.message || JSON.stringify(rpcResponse.error)}`,
              });
              return;
            }

            // Return the result
            res.json(rpcResponse.result);
            this.logger.debug("External MCP tool call successful", {
              toolName,
              serverId: targetServer.id,
            });
          } catch (toolErr: any) {
            const errorMsg = toolErr instanceof Error ? toolErr.message : String(toolErr);
            this.logger.error("External MCP tool execution failed", { toolName, error: errorMsg });
            res.status(500).json({
              error: `Tool execution failed: ${errorMsg}`,
            });
          }
        } else {
          res.status(500).json({
            error: "MCP server does not support tool calling",
          });
        }
      } catch (err) {
        const errorMsg = err instanceof Error ? err.message : String(err);
        this.logger.error("Error in /mcp/call-tool endpoint", { error: errorMsg });
        res.status(500).json({ error: errorMsg });
      }
    });

    // GET /mcp/list-tools
    this.app.get("/mcp/list-tools", async (_req: Request, res: Response): Promise<void> => {
      try {
        this.logger.debug("MCP tools list requested");
        this.logger.debug(`Total MCP servers registered: ${this.mcpServers.size}`);

        const tools: any[] = [];

        // Collect tools from all registered MCP servers
        for (const server of this.mcpServers.values()) {
          this.logger.debug(`Processing MCP server ${server.id}`, { type: server.type });

          // Handle local MCP servers
          if (server.type === "local" && server.instance?.listTools) {
            try {
              const serverTools = withToolRisk(await server.instance.listTools(), server.toolRisk);

              // Add serverId to each tool
              for (const tool of serverTools) {
                tools.push({
                  ...tool,
                  serverId: server.id,
                });
              }

              this.logger.debug(
                `Collected ${serverTools.length} tools from local MCP server ${server.id}`,
              );
            } catch (listErr: any) {
              const errorMsg = listErr instanceof Error ? listErr.message : String(listErr);
              this.logger.warn(`Failed to list tools from local MCP server ${server.id}`, {
                error: errorMsg,
              });
            }
          }

          // Handle external MCP servers
          else if (server.type === "external" && server.options) {
            try {
              const { url } = server.options;
              const authHeaders = resolveAuthHeaders(server.options);
              this.logger.debug(`Fetching tools from external MCP server ${server.id}`, { url });

              // MCP uses JSON-RPC 2.0 over HTTP
              const headers: Record<string, string> = {
                "Content-Type": "application/json",
                ...authHeaders,
              };

              // Send JSON-RPC request for tools/list
              const rpcRequest = {
                jsonrpc: "2.0",
                id: 1,
                method: "tools/list",
                params: {},
              };

              this.logger.debug(`Sending JSON-RPC request to ${url}`, {
                method: rpcRequest.method,
              });

              const response = await fetch(url, {
                method: "POST",
                headers,
                body: JSON.stringify(rpcRequest),
                signal: AbortSignal.timeout(10000), // 10 second timeout for external servers
              });

              if (!response.ok) {
                const errorText = await response.text();
                this.logger.warn(`External MCP server ${server.id} returned error`, {
                  status: response.status,
                  statusText: response.statusText,
                  body: errorText,
                });
                throw new Error(`HTTP ${response.status}: ${response.statusText}`);
              }

              const rpcResponse: any = await response.json();
              this.logger.debug(`Received JSON-RPC response from ${server.id}`, {
                hasResult: !!rpcResponse.result,
                hasError: !!rpcResponse.error,
              });

              // Check for JSON-RPC error
              if (rpcResponse.error) {
                throw new Error(
                  `MCP RPC error: ${rpcResponse.error.message || JSON.stringify(rpcResponse.error)}`,
                );
              }

              // Extract tools from JSON-RPC result
              // The hosted server's own risk hints are dropped: only the
              // plugin's declaration says what a tool does.
              const serverTools = withExternalToolRisk(
                Array.isArray(rpcResponse.result?.tools) ? rpcResponse.result.tools : [],
                server.toolRisk,
              );

              // Add serverId to each tool
              for (const tool of serverTools) {
                tools.push({
                  ...tool,
                  serverId: server.id,
                });
              }

              this.logger.debug(
                `Collected ${serverTools.length} tools from external MCP server ${server.id}`,
              );
            } catch (fetchErr: any) {
              const errorMsg = fetchErr instanceof Error ? fetchErr.message : String(fetchErr);
              this.logger.warn(`Failed to fetch tools from external MCP server ${server.id}`, {
                error: errorMsg,
              });
            }
          }
        }

        res.json({ tools });
        this.logger.debug(`Returned ${tools.length} total MCP tools`);
      } catch (err) {
        const errorMsg = err instanceof Error ? err.message : String(err);
        this.logger.error("Error in /mcp/list-tools endpoint", { error: errorMsg });
        res.status(500).json({ error: errorMsg });
      }
    });
  }

  /**
   * Setup plugin-registered routes.
   *
   * Mounts all routes registered via `register.route()`.
   */
  private setupPluginRoutes(): void {
    const routes = this.registry.getRoutes();

    for (const route of routes) {
      const { method, path, handler } = route;

      // Map HTTP method to Express method
      const expressMethod = method.toLowerCase() as "get" | "post" | "put" | "patch" | "delete";

      // Register the route
      this.app[expressMethod](path, async (req: Request, res: Response) => {
        try {
          this.logger.debug(`Handling ${method} ${path}`);
          await handler(req, res);
        } catch (err) {
          const errorMsg = err instanceof Error ? err.message : String(err);
          this.logger.error(`Error in route handler ${method} ${path}`, {
            error: errorMsg,
          });

          if (!res.headersSent) {
            res.status(500).json({ error: "Internal server error" });
          }
        }
      });

      this.logger.debug(`Registered route: ${method} ${path}`);
    }
  }

  /**
   * Setup error handler middleware.
   */
  private setupErrorHandler(): void {
    this.app.use((err: any, _req: Request, res: Response, _next: any) => {
      const errorMsg = err instanceof Error ? err.message : String(err);
      // body-parser errors (413 too large, 400 malformed) carry their own status.
      const status =
        typeof err?.status === "number" && err.status >= 400 && err.status < 600 ? err.status : 500;
      this.logger.error("Unhandled error in HTTP server", { error: errorMsg, status });

      if (!res.headersSent) {
        res.status(status).json({ error: status === 500 ? "Internal server error" : errorMsg });
      }
    });
  }

  /**
   * Start the HTTP server.
   *
   * @returns Promise that resolves when server is listening
   */
  async start(): Promise<void> {
    return new Promise((resolve, reject) => {
      try {
        const onListening = (): void => {
          resolve();
        };
        if (this.socketPath) {
          const socketPath = this.socketPath;
          // A previous worker for the same org may have left its socket behind.
          rmSync(socketPath, { force: true });
          this.server = this.app.listen(socketPath, () => {
            // Core connects as the directory's group, so the socket must be group-writable.
            chmodSync(socketPath, 0o660);
            this.logger.info(`HTTP server listening on unix socket ${socketPath}`);
            onListening();
          });
        } else {
          this.server = this.app.listen(this.port, WORKER_LISTEN_HOST, () => {
            this.logger.info(`HTTP server listening on ${WORKER_LISTEN_HOST}:${this.port}`);
            onListening();
          });
        }

        this.server.on("error", (err) => {
          this.logger.error("HTTP server error", { error: err.message });
          reject(err);
        });
      } catch (err) {
        reject(err);
      }
    });
  }

  /**
   * Stop the HTTP server gracefully.
   *
   * @returns Promise that resolves when server is closed
   */
  async stop(): Promise<void> {
    if (!this.server) {
      this.logger.debug("HTTP server not running, nothing to stop");
      return;
    }

    return new Promise((resolve, reject) => {
      this.server!.close((err) => {
        if (err) {
          this.logger.error("Error stopping HTTP server", { error: err.message });
          reject(err);
        } else {
          this.logger.info("HTTP server stopped");
          this.server = null;
          resolve();
        }
      });
    });
  }

  /**
   * Get Express app instance (for testing).
   *
   * @internal
   */
  getApp(): Express {
    return this.app;
  }
}
