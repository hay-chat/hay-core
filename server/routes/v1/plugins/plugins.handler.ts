import { z } from "zod";
import { isAllowedConnectReturn } from "@server/lib/connect-return";
import { TRPCError } from "@trpc/server";
import { toClientError } from "@server/trpc/client-error";
import { authenticatedProcedure, scopedProcedure } from "@server/trpc";
import { RESOURCES, ACTIONS } from "@server/types/scopes";
import { hasPluginCredentials, pickHealthCheckTool } from "@server/lib/plugin-health-tool";
import {
  assertCustomPluginsAllowed,
  isPluginVisibleToOrganization,
  pluginManagerService,
} from "@server/services/plugin-manager.service";
import { pluginRegistryRepository } from "@server/repositories/plugin-registry.repository";
import { pluginInstanceRepository } from "@server/repositories/plugin-instance.repository";
import { getPluginRunnerService } from "@server/services/plugin-runner.service";
import { pluginCronService } from "@server/services/plugin-cron.service";
import { decryptConfig, hasEncryptedWrapper, isEncrypted } from "@server/lib/auth/utils/encryption";
import { invalidEgressConfigKeys } from "@server/plugin-host/egress-policy";
import { dropManagedOverrides, resolveConfigWithEnv } from "@server/lib/config-resolver";
import { configEnvAllowList } from "@server/lib/plugin-env";
import { oauthService } from "@server/services/oauth.service";
import { auditLogService } from "@server/services/audit-log.service";
import { watchStoreConnection } from "@server/services/store-connection-events";
import { createPluginInstallProgress } from "@server/lib/plugin-install-progress";
import { v4 as uuidv4 } from "uuid";
import type { HayPluginManifest } from "@server/types/plugin.types";
import type { AuthMethodDescriptor, ConfigFieldDescriptor } from "@server/types/plugin-sdk.types";
import { MCPClientFactory } from "@server/services/mcp-client-factory.service";
import { toPluginInstanceDto } from "./plugin-instance.dto";
import { PluginStatus } from "@server/entities/plugin-registry.entity";
import {
  defaultDeps,
  resolveConnections,
  type ConnectionState,
} from "@server/services/setup/connection";
import {
  mergeWithStoredConfig,
  separateConfigAndAuth,
  hasAuthChanges,
  extractAuthState,
} from "@server/lib/plugin-utils";
import { fetchToolsFromWorker, fetchAndStoreTools } from "@server/services/plugin-tools.service";
import { readFile } from "fs/promises";
import { join, resolve } from "path";
import { existsSync } from "fs";
import { createLogger } from "@server/lib/logger";
import {
  canOrganizationLoadPluginUI,
  signPluginUiUrl,
} from "@server/services/plugin-asset.service";
import { workerFetch } from "@server/lib/worker-client";

const logger = createLogger("plugins");

/** Installing, enabling and configuring plugins is reserved for plugin managers (admins). */
const pluginManageProcedure = scopedProcedure(RESOURCES.PLUGINS, ACTIONS.MANAGE);
const pluginReadProcedure = scopedProcedure(RESOURCES.PLUGINS, ACTIONS.READ);

interface PluginHealthCheckResult {
  success: boolean;
  status: "healthy" | "unhealthy" | "unconfigured";
  message?: string;
  error?: string;
  tools?: Array<{ name: string; description: string }>;
  testedAt: Date;
}

/** Encrypted values are only ever produced by the server, never accepted from a client. */
function assertNoEncryptedValues(values: Record<string, unknown>): void {
  if (hasEncryptedWrapper(values)) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "Invalid configuration value" });
  }
}

/** `mcpServers` is written by core from what the plugin worker reports, never by a client. */
function withoutServerOwnedKeys({
  mcpServers: _mcpServers,
  ...values
}: Record<string, unknown>): Record<string, unknown> {
  return values;
}

/** Settings that pick the host the plugin talks to must name a public host. */
function assertPublicHostSettings(
  manifest: HayPluginManifest,
  configSchema: Record<string, ConfigFieldDescriptor> | undefined,
  values: Record<string, unknown>,
): void {
  const [invalidHostKey] = invalidEgressConfigKeys(manifest.network?.egress, values);
  if (invalidHostKey) {
    const label = configSchema?.[invalidHostKey]?.label || invalidHostKey;
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: `${label} must be a public host name (no IP address)`,
    });
  }
}

/** The plugin, if it is a core plugin or belongs to this organization. */
function getVisiblePlugin(pluginId: string, organizationId: string) {
  const plugin = pluginManagerService.getPlugin(pluginId);
  if (!plugin || !isPluginVisibleToOrganization(plugin, organizationId)) {
    throw new TRPCError({ code: "NOT_FOUND", message: `Plugin ${pluginId} not found` });
  }
  return plugin;
}

/** Organization-supplied plugin code only runs on servers that accept it. */
function assertPluginCodeAllowed(sourceType: string): void {
  if (sourceType === "core") return;
  try {
    assertCustomPluginsAllowed();
  } catch (error) {
    throw new TRPCError({ code: "FORBIDDEN", message: (error as Error).message });
  }
}

/**
 * Plugin i18n files are vue-i18n messages, where a literal such as "@" is written
 * `{'@'}`. Copy served outside vue-i18n gets the literal itself.
 */
export function plainText(message: string | undefined): string {
  return (message ?? "").replace(/\{'([^']*)'\}/g, "$1");
}

/**
 * Get all available plugins (core + organization's custom plugins)
 */
export const getAllPlugins = authenticatedProcedure
  .input(z.object({ locale: z.string().optional() }).optional())
  .query(async ({ ctx, input }) => {
    const locale = input?.locale ?? "en";
    const canReadPlugins = ctx.user!.hasScope(RESOURCES.PLUGINS, ACTIONS.READ);

    // Get plugins visible to this organization (core + org's custom)
    const plugins = await pluginRegistryRepository.findByOrganization(ctx.organizationId!);

    // Get enabled instances for this organization
    const instances = await pluginInstanceRepository.findByOrganization(ctx.organizationId!);
    const enabledPluginIds = new Set(instances.filter((i) => i.enabled).map((i) => i.pluginId));

    return plugins
      .filter((plugin) => {
        const manifest = plugin.manifest as HayPluginManifest;
        // Filter out invisible plugins from the marketplace listing
        if (manifest.invisible) return false;

        // Filter out plugins marked as not_found (source files removed)
        if (plugin.status === PluginStatus.NOT_FOUND) return false;

        return true;
      })
      .map((plugin) => {
        const manifest = plugin.manifest as HayPluginManifest;

        // Use metadata for runtime config
        const configSchema = plugin.metadata?.configSchema || {};
        // Capabilities remain in manifest
        const capabilities = manifest.capabilities;
        // Marketplace copy in the caller's language, for plugins that are not enabled too.
        const copy = manifest.i18n ? resolvePluginLocale(manifest.i18n, locale) : undefined;
        const description = plainText(copy?.description) || manifest.description || "";

        const result = {
          id: plugin.pluginId, // Use pluginId as the identifier for frontend
          dbId: plugin.id, // Keep database ID for reference
          name: plainText(copy?.name) || plugin.name,
          version: plugin.version,
          type: manifest.type,
          channel: manifest.channel, // Channel identifier for channel-type plugins (undefined otherwise)
          description,
          // One short sentence for the marketplace card.
          summary: plainText(copy?.summary) || description,
          marketplaceCategory: manifest.marketplaceCategory ?? null,
          installed: plugin.installed,
          built: plugin.built,
          enabled: enabledPluginIds.has(plugin.id),
          hasConfiguration: Object.keys(configSchema).length > 0,
          hasCustomUI: !!manifest.ui?.configuration,
          capabilities, // From manifest
          features: manifest.capabilities?.chat_connector?.features || {},
          sourceType: plugin.sourceType,
          isCustom: plugin.sourceType === "custom",
          uploadedAt: plugin.uploadedAt,
          status: plugin.status || PluginStatus.AVAILABLE, // Include status field
          // Settings schema and source details are for roles that can read plugins.
          ...(canReadPlugins && {
            configSchema, // Runtime config schema from metadata
            uploadedBy: plugin.uploadedBy,
            metadata: plugin.metadata, // Include full metadata
            // Git-sourced plugin fields
            gitRepoFullName: plugin.gitRepoFullName,
            gitBranch: plugin.gitBranch,
            gitLastCommitSha: plugin.gitLastCommitSha,
            gitLastSyncAt: plugin.gitLastSyncAt,
            gitSyncError: plugin.gitSyncError,
            gitAvailableCommitSha: plugin.gitAvailableCommitSha,
          }),
        };

        return result;
      });
  });

/**
 * Whether each enabled plugin is really connected, as the setup board judges it
 * (services/setup/connection.ts). The plugin list never waits on this: it asks
 * plugin workers, each with its own timeout.
 */
export const getConnectionStates = authenticatedProcedure.query(
  async ({ ctx }): Promise<Record<string, ConnectionState>> => {
    const instances = await pluginInstanceRepository.findByOrganization(ctx.organizationId!);
    const enabledIds = instances
      .filter((instance) => instance.enabled)
      .map((instance) => instance.plugin?.pluginId)
      .filter((id): id is string => !!id);

    // Only plugins that give the agent tools need tools to count as connected.
    const hasTools = (pluginId: string) => {
      const capabilities = pluginManagerService.getPlugin(pluginId)?.manifest?.capabilities;
      return Array.isArray(capabilities) && capabilities.includes("mcp");
    };

    const deps = await defaultDeps(ctx.organizationId!);
    const [withTools, withoutTools] = await Promise.all([
      resolveConnections(enabledIds.filter(hasTools), deps, { needsTools: true }),
      resolveConnections(
        enabledIds.filter((id) => !hasTools(id)),
        deps,
        { needsTools: false },
      ),
    ]);
    return Object.fromEntries([...withTools, ...withoutTools]);
  },
);

/**
 * Get a specific plugin by ID
 */
export const getPlugin = scopedProcedure(RESOURCES.PLUGINS, ACTIONS.READ)
  .input(
    z.object({
      pluginId: z.string(),
    }),
  )
  .query(async ({ ctx, input }) => {
    const plugin = pluginManagerService.getPlugin(input.pluginId);

    if (!plugin || !isPluginVisibleToOrganization(plugin, ctx.organizationId!)) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: `Plugin ${input.pluginId} not found`,
      });
    }

    // Check if plugin source files are missing
    if (plugin.status === PluginStatus.NOT_FOUND) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: `Plugin ${input.pluginId} source files not found. The plugin may have been removed.`,
      });
    }

    const manifest = plugin.manifest as HayPluginManifest;

    // Get plugin instance for this organization
    const instance = await pluginInstanceRepository.findByOrgAndPlugin(
      ctx.organizationId!,
      input.pluginId,
    );

    // Use cached metadata first, then try worker if needed
    let configSchema = manifest.configSchema;

    // Return cached metadata even when not enabled
    if (plugin.metadata?.configSchema) {
      configSchema = plugin.metadata.configSchema;
    }

    // For enabled plugins, try fetching fresh metadata from worker
    if (instance && instance.enabled) {
      try {
        const runner = getPluginRunnerService();
        const worker = runner.getWorker(ctx.organizationId!, input.pluginId);
        if (worker && worker.port) {
          const metadataResponse = await workerFetch(worker.port, "/metadata", {
            signal: AbortSignal.timeout(5000),
          });
          if (metadataResponse.ok) {
            const metadata = await metadataResponse.json();
            if (metadata.configSchema) {
              configSchema = metadata.configSchema;
            }
            // Update database metadata (wrap under `metadata` — the repo reads data.metadata)
            await pluginRegistryRepository.updateMetadata(input.pluginId, {
              metadata,
              metadataFetchedAt: new Date(),
              metadataState: "fresh",
            });

            // Update in-memory registry
            const updatedPlugin = pluginManagerService.getPlugin(input.pluginId);
            if (updatedPlugin) {
              updatedPlugin.metadata = metadata;
            }
          }
        } else {
          // Worker not running, try to start it
          const newWorker = await runner.startWorker(ctx.organizationId!, input.pluginId);
          if (newWorker && newWorker.port) {
            const metadataResponse2 = await workerFetch(newWorker.port, "/metadata", {
              signal: AbortSignal.timeout(5000),
            });
            if (metadataResponse2.ok) {
              const metadata2 = await metadataResponse2.json();
              if (metadata2.configSchema) {
                configSchema = metadata2.configSchema;
              }
              // Update database metadata (wrap under `metadata` — the repo reads data.metadata)
              await pluginRegistryRepository.updateMetadata(input.pluginId, {
                metadata: metadata2,
                metadataFetchedAt: new Date(),
                metadataState: "fresh",
              });

              // Update in-memory registry
              const updatedPlugin2 = pluginManagerService.getPlugin(input.pluginId);
              if (updatedPlugin2) {
                updatedPlugin2.metadata = metadata2;
              }
            }
          }
        }
      } catch (error) {
        logger.warn(
          { err: error, pluginId: input.pluginId },
          "Failed to fetch metadata from worker",
        );
      }
    }

    // Build configuration data
    let configuration: Record<string, any> = {};
    let configMetadata: Record<string, any> = {};
    let oauthAvailable = false;
    let oauthConfigured = false;
    let oauthConnected = false;

    if (!instance) {
      // Return default configuration from manifest or worker metadata
      if (configSchema) {
        Object.entries(configSchema).forEach(([key, field]) => {
          if (field.default !== undefined) {
            configuration[key] = field.default;
          }
        });
      }
    } else {
      // Use config resolver to get values with .env fallback and metadata
      const resolved = configSchema
        ? resolveConfigWithEnv(
            instance.config,
            configSchema as Record<string, ConfigFieldDescriptor>,
            {
              decrypt: true,
              maskSecrets: true,
              allowedEnv: configEnvAllowList(plugin),
            },
          )
        : { values: {}, metadata: {} };

      configuration = { ...resolved.values };
      configMetadata = resolved.metadata;

      // Add auth credentials (encrypted fields) and mask them
      if (instance.authState?.credentials) {
        for (const [key, value] of Object.entries(instance.authState.credentials)) {
          if (value !== null && value !== undefined) {
            configuration[key] = "*".repeat(8);
          }
        }
      }

      // Check OAuth status
      if (plugin.metadata?.authMethods) {
        const oauth2Method = plugin.metadata.authMethods.find(
          (method: AuthMethodDescriptor) => method.type === "oauth2",
        );
        if (oauth2Method) {
          oauthAvailable = true;

          const clientIdFieldName = oauth2Method.clientId;
          const clientSecretFieldName = oauth2Method.clientSecret;

          if (clientIdFieldName && clientSecretFieldName) {
            const hasClientId = !!(
              resolved.metadata[clientIdFieldName]?.hasValue ||
              instance.authState?.credentials?.[clientIdFieldName]
            );
            const hasClientSecret = !!(
              resolved.metadata[clientSecretFieldName]?.hasValue ||
              instance.authState?.credentials?.[clientSecretFieldName]
            );

            oauthConfigured = hasClientId && hasClientSecret;
          }

          // Check if OAuth is connected via authState
          if (instance.authState?.credentials?.accessToken) {
            oauthConnected = true;
          }
        }
      }
    }

    // Live MCP tools registered by the running plugin worker.
    // The MCP spec uses `inputSchema` (camelCase) on the wire — accept either
    // shape in case older cached entries use snake_case.
    const liveTools =
      instance && instance.enabled
        ? getToolsFromConfig(instance.config).map((tool) => ({
            name: tool.name,
            title: tool.title,
            description: tool.description || "",
            input_schema: tool.inputSchema ?? tool.input_schema,
            annotations: tool.annotations,
          }))
        : [];

    return {
      // Plugin metadata
      id: plugin.pluginId,
      dbId: plugin.id,
      name: plugin.name,
      version: plugin.version,
      type: manifest.type,
      pluginPath: plugin.pluginPath,
      sourceType: plugin.sourceType,
      manifest,
      metadata: plugin.metadata,
      installed: plugin.installed,
      built: plugin.built,
      status: plugin.status || PluginStatus.AVAILABLE,
      tools: liveTools,

      // Configuration data (from getPluginConfiguration)
      configuration,
      configMetadata,
      enabled: instance ? instance.enabled : false,
      instanceId: instance ? instance.id : null,
      oauthAvailable,
      oauthConfigured,
      oauthConnected,
      authMethod: instance?.authState?.methodId ?? instance?.authMethod ?? null,
      authValidatedAt: instance?.authValidatedAt ?? null,
      // Generic "channel failing" signal (D13-11); null when never reported.
      channelHealth: instance?.channelHealth ?? null,
    };
  });

/**
 * Get plugin instances for the organization
 */
export const getPluginInstances = scopedProcedure(RESOURCES.PLUGINS, ACTIONS.READ).query(
  async ({ ctx }) => {
    const instances = await pluginInstanceRepository.findByOrganization(ctx.organizationId!);
    return instances.map(toPluginInstanceDto);
  },
);

/**
 * Enable a plugin for the organization
 */
export const enablePlugin = pluginManageProcedure
  .input(
    z.object({
      pluginId: z.string(),
      configuration: z.record(z.string(), z.any()).optional(),
      /** Client-chosen id; when set, each step is reported over the websocket. */
      progressId: z.string().uuid().optional(),
    }),
  )
  .mutation(async ({ ctx, input }) => {
    if (input.configuration) assertNoEncryptedValues(input.configuration);
    const configuration = withoutServerOwnedKeys(input.configuration ?? {});

    const plugin = pluginManagerService.getPlugin(input.pluginId);

    if (!plugin) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: `Plugin ${input.pluginId} not found`,
      });
    }

    // Validate organization access for custom and git plugins
    if (!isPluginVisibleToOrganization(plugin, ctx.organizationId!)) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "Cannot enable plugins from other organizations",
      });
    }

    assertPluginCodeAllowed(plugin.sourceType);

    const manifest = plugin.manifest as HayPluginManifest;
    const configSchema = (plugin.metadata?.configSchema ?? manifest.configSchema) as
      Record<string, ConfigFieldDescriptor> | undefined;
    const settings = dropManagedOverrides(configuration, configSchema, configEnvAllowList(plugin));
    assertPublicHostSettings(manifest, configSchema, settings);

    const progress = createPluginInstallProgress(
      ctx.organizationId!,
      input.pluginId,
      input.progressId,
    );

    try {
      if (pluginManagerService.needsInstallation(input.pluginId)) {
        logger.info({ pluginName: plugin.name }, "Starting installation for plugin");
        await progress.run("install", () => pluginManagerService.installPlugin(input.pluginId));
      } else {
        progress.mark("install", "skipped");
      }

      if (pluginManagerService.needsBuilding(input.pluginId)) {
        logger.info({ pluginName: plugin.name }, "Starting build for plugin");
        await progress.run("build", () => pluginManagerService.buildPlugin(input.pluginId));
      } else {
        progress.mark("build", "skipped");
      }

      // Only enable plugin if installation and build succeeded
      logger.info({ pluginName: plugin.name }, "Enabling plugin for organization");
      progress.mark("enable", "active");
      const reportStoreConnected = await watchStoreConnection(
        ctx.organizationId!,
        ctx.user?.id,
        input.pluginId,
      );
      const instance = await pluginInstanceRepository.enablePlugin(
        ctx.organizationId!,
        input.pluginId,
        settings,
      );

      logger.info({ pluginName: plugin.name }, "Plugin successfully enabled");
      await reportStoreConnected();
      await auditLogService.record({
        userId: ctx.user?.id,
        organizationId: ctx.organizationId,
        action: "plugin.enable",
        resource: "plugin",
        changes: { pluginId: input.pluginId },
        ipAddress: ctx.ipAddress,
        userAgent: ctx.userAgent,
      });

      // Register any plugin-declared cron jobs for this org (HAY-221). Non-fatal.
      try {
        await pluginCronService.registerForInstance(ctx.organizationId!, input.pluginId);
      } catch (cronError) {
        logger.error(
          { err: cronError, pluginName: plugin.name },
          "Failed to register plugin cron jobs",
        );
      }
      progress.mark("enable", "done");

      // For MCP plugins, start the worker immediately so it can register its MCP servers
      const capabilities = Array.isArray(manifest.capabilities) ? manifest.capabilities : [];

      if (capabilities.includes("mcp")) {
        logger.info({ pluginName: plugin.name }, "Starting worker for MCP plugin");
        progress.mark("start", "active");
        try {
          await pluginManagerService.getOrStartWorker(ctx.organizationId!, input.pluginId);
          logger.info({ pluginName: plugin.name }, "Worker started for plugin");
          progress.mark("start", "done");
        } catch (workerError) {
          logger.error(
            { err: workerError, pluginName: plugin.name },
            "Failed to start worker for plugin",
          );
          // Don't fail the entire enable operation if worker fails to start
          // The worker can be started later on-demand
          progress.mark("start", "skipped");
        }
      } else {
        progress.mark("start", "skipped");
      }

      return {
        success: true,
        instance: toPluginInstanceDto(instance),
      };
    } catch (error) {
      logger.error({ err: error, pluginName: plugin.name }, "Failed to enable plugin");
      throw toClientError(error, "INTERNAL_SERVER_ERROR", `Failed to enable ${plugin.name}`);
    }
  });

/**
 * Disable a plugin for the organization
 */
export const disablePlugin = pluginManageProcedure
  .input(
    z.object({
      pluginId: z.string(),
    }),
  )
  .mutation(async ({ ctx, input }) => {
    const plugin = pluginManagerService.getPlugin(input.pluginId);
    if (!plugin) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: `Plugin ${input.pluginId} not found`,
      });
    }

    // Call plugin's disable hook (if worker running)
    const worker = pluginManagerService.getWorker(ctx.organizationId!, input.pluginId);
    if (worker) {
      try {
        const abortController = new AbortController();
        const timeoutId = setTimeout(() => abortController.abort(), 5000);

        // `reason: "disabled"` tells the plugin this is a real disable, not a
        // restart, so it may remove what it registered at the provider.
        await workerFetch(worker.port, "/disable", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ reason: "disabled" }),
          signal: abortController.signal,
        });

        clearTimeout(timeoutId);
        logger.info({ pluginName: plugin.name }, "Called /disable hook for plugin");
      } catch (error) {
        logger.warn({ err: error, pluginName: plugin.name }, "Plugin disable hook failed");
        // Continue anyway - cleanup failure should not block disable
      }
    }

    // Unregister plugin-declared cron jobs for this org (HAY-221).
    pluginCronService.unregisterForInstance(ctx.organizationId!, input.pluginId);

    // Stop worker
    await pluginManagerService.stopPluginWorker(ctx.organizationId!, input.pluginId);

    // Disable in database
    await pluginInstanceRepository.disablePlugin(ctx.organizationId!, input.pluginId);
    await auditLogService.record({
      userId: ctx.user?.id,
      organizationId: ctx.organizationId,
      action: "plugin.disable",
      resource: "plugin",
      changes: { pluginId: input.pluginId },
      ipAddress: ctx.ipAddress,
      userAgent: ctx.userAgent,
    });

    return {
      success: true,
    };
  });

/**
 * Restart a plugin worker without losing configuration
 */
export const restartPlugin = pluginManageProcedure
  .input(
    z.object({
      pluginId: z.string(),
    }),
  )
  .mutation(async ({ ctx, input }) => {
    const plugin = getVisiblePlugin(input.pluginId, ctx.organizationId!);

    // Verify the plugin instance exists and is enabled
    const instance = await pluginInstanceRepository.findByOrgAndPlugin(
      ctx.organizationId!,
      input.pluginId,
    );

    if (!instance) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: `Plugin ${plugin.name} is not configured for this organization`,
      });
    }

    if (!instance.enabled) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: `Plugin ${plugin.name} is disabled. Enable it first before restarting.`,
      });
    }

    try {
      logger.info({ pluginName: plugin.name }, "Restarting worker for plugin");

      // Call plugin's disable hook (if worker running)
      const worker = pluginManagerService.getWorker(ctx.organizationId!, input.pluginId);
      if (worker) {
        try {
          const abortController = new AbortController();
          const timeoutId = setTimeout(() => abortController.abort(), 5000);

          await workerFetch(worker.port, "/disable", {
            method: "POST",
            signal: abortController.signal,
          });

          clearTimeout(timeoutId);
          logger.info({ pluginName: plugin.name }, "Called /disable hook before restart");
        } catch (error) {
          logger.warn(
            { err: error, pluginName: plugin.name },
            "Plugin disable hook failed before restart",
          );
          // Continue anyway - cleanup failure should not block restart
        }
      }

      // Stop the worker
      await pluginManagerService.stopPluginWorker(ctx.organizationId!, input.pluginId);
      logger.info({ pluginName: plugin.name }, "Worker stopped for plugin");

      // For MCP plugins, start the worker immediately
      const manifest = plugin.manifest as any;
      const capabilities = Array.isArray(manifest.capabilities) ? manifest.capabilities : [];

      if (capabilities.includes("mcp")) {
        logger.info({ pluginName: plugin.name }, "Starting worker for MCP plugin");
        await pluginManagerService.getOrStartWorker(ctx.organizationId!, input.pluginId);
        logger.info({ pluginName: plugin.name }, "Worker restarted for plugin");
      }

      return {
        success: true,
        message: `Worker for ${plugin.name} restarted successfully`,
      };
    } catch (error) {
      logger.error({ err: error, pluginName: plugin.name }, "Failed to restart plugin");
      throw toClientError(error, "INTERNAL_SERVER_ERROR", `Failed to restart ${plugin.name}`);
    }
  });

/**
 * Configure a plugin (with auth separation)
 */
export const configurePlugin = pluginManageProcedure
  .input(
    z.object({
      pluginId: z.string(),
      configuration: z.record(z.string(), z.any()),
    }),
  )
  .mutation(async ({ ctx, input }) => {
    assertNoEncryptedValues(input.configuration);
    const plugin = getVisiblePlugin(input.pluginId, ctx.organizationId!);
    assertPluginCodeAllowed(plugin.sourceType);

    const manifest = plugin.manifest as HayPluginManifest;
    const instance = await pluginInstanceRepository.findByOrgAndPlugin(
      ctx.organizationId!,
      input.pluginId,
    );

    // Get plugin registry to access metadata (if available)
    const pluginRegistry = await pluginRegistryRepository.findByPluginId(input.pluginId);
    const metadata = pluginRegistry?.metadata; // Metadata from /metadata endpoint

    const configSchema = metadata?.configSchema || manifest.configSchema;
    // Managed values are read-only unless the instance allows overriding them.
    const allowedEnv = configEnvAllowList(plugin);
    const configuration = withoutServerOwnedKeys(input.configuration);
    const submitted = dropManagedOverrides(
      configuration,
      configSchema as Record<string, ConfigFieldDescriptor> | undefined,
      allowedEnv,
    );
    // Masked or omitted fields keep their stored value (config or auth credentials).
    const finalConfig = instance
      ? mergeWithStoredConfig(
          submitted,
          {
            ...(instance.config ? decryptConfig(instance.config) : {}),
            ...(instance.authState?.credentials ?? {}),
          },
          configSchema as Record<string, ConfigFieldDescriptor> | undefined,
        )
      : submitted;

    // Separate config and auth
    const { config, authState } = separateConfigAndAuth(finalConfig, metadata);

    // Validate required fields are satisfied by either DB config or .env fallback
    // Need to merge config + auth credentials to check all required fields
    if (configSchema) {
      const mergedForValidation = {
        ...config,
        ...(authState?.credentials || {}),
      };

      const resolved = resolveConfigWithEnv(
        mergedForValidation,
        configSchema as Record<string, ConfigFieldDescriptor>,
        {
          decrypt: false,
          maskSecrets: false,
          allowedEnv,
        },
      );

      // Check for missing required fields
      for (const [key, field] of Object.entries(configSchema)) {
        if (field.required && !resolved.values[key]) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: `Required field "${field.label || key}" is not configured. Please provide a value.`,
          });
        }
      }
    }

    assertPublicHostSettings(
      manifest,
      configSchema as Record<string, ConfigFieldDescriptor> | undefined,
      { ...config, ...(authState?.credentials ?? {}) },
    );

    // Validate auth if auth fields changed
    if (metadata && authState && hasAuthChanges(configuration, metadata)) {
      logger.info({ pluginName: plugin.name }, "Auth fields changed, validating credentials");

      try {
        const worker = pluginManagerService.getWorker(ctx.organizationId!, input.pluginId);

        // Only validate if worker is running
        if (worker) {
          const abortController = new AbortController();
          const timeoutId = setTimeout(() => abortController.abort(), 10000);

          try {
            const response = await workerFetch(worker.port, "/validate-auth", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ config, authState }),
              signal: abortController.signal,
            });

            clearTimeout(timeoutId);

            if (!response.ok) {
              throw new Error("Validation request failed");
            }

            const result = await response.json();

            if (!result.valid) {
              throw new TRPCError({
                code: "BAD_REQUEST",
                message: `Auth validation failed: ${result.error || "Invalid credentials"}`,
              });
            }

            logger.info({ pluginName: plugin.name }, "Auth validated successfully");
          } catch (error: any) {
            clearTimeout(timeoutId);
            if (error.name === "AbortError") {
              throw new TRPCError({
                code: "TIMEOUT",
                message: "Auth validation timeout (>10s)",
              });
            }
            throw error;
          }
        } else {
          logger.debug(
            { pluginName: plugin.name },
            "Worker not running or SDK v1, skipping auth validation",
          );
        }
      } catch (error: any) {
        // If it's already a TRPCError, rethrow it
        if (error instanceof TRPCError) {
          throw error;
        }

        // Otherwise wrap it
        logger.error({ err: error, pluginName: plugin.name }, "Auth validation failed");
        throw toClientError(error, "INTERNAL_SERVER_ERROR", "Auth validation failed");
      }
    }

    const reportStoreConnected = await watchStoreConnection(
      ctx.organizationId!,
      ctx.user?.id,
      input.pluginId,
    );

    if (!instance) {
      // Create new instance if it doesn't exist
      const newInstance = await pluginInstanceRepository.enablePlugin(
        ctx.organizationId!,
        input.pluginId,
        config,
      );

      // Save auth state separately
      if (authState) {
        await pluginInstanceRepository.updateAuthState(
          newInstance.id,
          ctx.organizationId!,
          authState,
        );
      }
      await reportStoreConnected();
      await auditLogService.record({
        userId: ctx.user?.id,
        organizationId: ctx.organizationId,
        action: authState ? "plugin.credentials.update" : "plugin.configure",
        resource: "plugin",
        changes: { pluginId: input.pluginId, configKeys: Object.keys(config) },
        ipAddress: ctx.ipAddress,
        userAgent: ctx.userAgent,
      });

      return {
        success: true,
        instance: toPluginInstanceDto(newInstance),
      };
    }

    // Update config (without auth fields)
    await pluginInstanceRepository.updateConfig(instance.id, config);

    // Update auth state separately if present
    if (authState) {
      // appGrant is core's record of which account was authorized, not a setting.
      const appGrant = instance.authState?.appGrant;
      await pluginInstanceRepository.updateAuthState(instance.id, ctx.organizationId!, {
        ...authState,
        ...(appGrant ? { appGrant } : {}),
      });
    }
    await reportStoreConnected();
    await auditLogService.record({
      userId: ctx.user?.id,
      organizationId: ctx.organizationId,
      action: authState ? "plugin.credentials.update" : "plugin.configure",
      resource: "plugin",
      changes: { pluginId: input.pluginId, configKeys: Object.keys(config) },
      ipAddress: ctx.ipAddress,
      userAgent: ctx.userAgent,
    });

    // Restart the plugin if it's currently running to apply new configuration
    const runner = getPluginRunnerService();
    if (runner.isRunning(ctx.organizationId!, input.pluginId)) {
      logger.info(
        { pluginName: plugin.name },
        "Configuration changed, restarting plugin to apply new settings",
      );
      try {
        // Stop and start worker to apply new configuration
        await runner.stopWorker(ctx.organizationId!, input.pluginId);
        await runner.startWorker(ctx.organizationId!, input.pluginId);
        logger.info({ pluginName: plugin.name }, "Plugin restarted with new configuration");
      } catch (error) {
        logger.error(
          { err: error, pluginName: plugin.name },
          "Failed to restart plugin after config change",
        );
        // Don't throw - config was saved successfully, restart failure is non-critical
      }
    }

    return {
      success: true,
      instance: toPluginInstanceDto(instance),
    };
  });

/**
 * Get all available MCP tools from enabled plugins
 *
 * Hybrid approach:
 * - Prefer live tools from running workers (fresh data)
 * - Fall back to database cache when workers offline
 * - Background refresh of cache when fetching from worker
 */
export const getMCPTools = pluginReadProcedure.query(async ({ ctx }) => {
  // Get all enabled plugin instances for this organization
  const instances = await pluginInstanceRepository.findByOrganization(ctx.organizationId!);
  const enabledInstances = instances.filter((i) => i.enabled);

  // Get all plugins
  const allPlugins = pluginManagerService.getAllPlugins();
  const pluginMap = new Map(allPlugins.map((p) => [p.id, p]));

  // Get plugin runner service for worker info
  const runnerService = getPluginRunnerService();

  const mcpTools: Array<{
    id: string;
    name: string;
    label: string;
    description: string;
    pluginId: string;
    pluginName: string;
    annotations?: {
      readOnlyHint?: boolean;
      destructiveHint?: boolean;
      idempotentHint?: boolean;
      openWorldHint?: boolean;
      title?: string;
    };
  }> = [];

  // Process each enabled plugin instance
  for (const instance of enabledInstances) {
    const plugin = pluginMap.get(instance.pluginId);
    if (!plugin) {
      continue;
    }

    const manifest = plugin.manifest as HayPluginManifest;

    // Check if plugin has MCP capability
    const capabilities = Array.isArray(manifest.capabilities) ? manifest.capabilities : [];

    if (!capabilities.includes("mcp")) {
      continue;
    }

    let tools: any[] = [];

    // Try to fetch from running worker first
    const workerInfo = runnerService.getWorker(ctx.organizationId!, plugin.id);

    if (workerInfo) {
      // Worker is running - fetch fresh tools (no fallback to cache)
      try {
        const abortController = new AbortController();
        const timeoutId = setTimeout(() => abortController.abort(), 3000); // 3s timeout

        const response = await workerFetch(workerInfo.port, "/mcp/list-tools", {
          signal: abortController.signal,
        });

        clearTimeout(timeoutId);

        if (response.ok) {
          const data = await response.json();
          tools = Array.isArray(data.tools) ? data.tools : [];

          // Background refresh of cache (non-blocking)
          if (tools.length > 0) {
            fetchAndStoreTools(workerInfo.port, ctx.organizationId!, plugin.id).catch((error) => {
              logger.error(
                { err: error, pluginId: plugin.id },
                "Background tool cache refresh failed",
              );
            });
          }
        } else {
          // Worker fetch failed - log error and return empty (don't mask with cached tools)
          const errorText = await response.text();
          logger.error(
            { pluginId: plugin.id, httpStatus: response.status, errorText },
            "Failed to fetch tools from worker",
          );
          tools = [];
        }
      } catch (error) {
        // Timeout or network error - log and return empty (don't mask with cached tools)
        logger.error({ err: error, pluginId: plugin.id }, "Failed to fetch tools from worker");
        tools = [];
      }
    } else {
      // No worker running - use database cache
      tools = getToolsFromConfig(instance.config);
    }

    // Add tools to result
    for (const tool of tools) {
      mcpTools.push({
        id: `${plugin.pluginId}:${tool.name}`, // Use pluginId (package name) not id (UUID)
        name: tool.name,
        label: tool.name,
        description: tool.description || "",
        pluginId: plugin.pluginId, // Plugin package ID (e.g., "hay-plugin-acme")
        pluginName: plugin.name,
        annotations: tool.annotations,
      });
    }
  }

  return mcpTools;
});

/**
 * Helper function to extract tools from instance config
 */
function getToolsFromConfig(config: any): any[] {
  const tools: any[] = [];

  // Check local MCP servers
  if (config?.mcpServers?.local && Array.isArray(config.mcpServers.local)) {
    for (const server of config.mcpServers.local) {
      if (server.tools && Array.isArray(server.tools)) {
        tools.push(...server.tools);
      }
    }
  }

  // Check remote MCP servers
  if (config?.mcpServers?.remote && Array.isArray(config.mcpServers.remote)) {
    for (const server of config.mcpServers.remote) {
      if (server.tools && Array.isArray(server.tools)) {
        tools.push(...server.tools);
      }
    }
  }

  return tools;
}

/**
 * Manually refresh MCP tools for a specific plugin
 *
 * Useful after plugin updates or when tools need to be re-discovered
 */
export const refreshMCPTools = pluginManageProcedure
  .input(z.object({ pluginId: z.string() }))
  .mutation(async ({ ctx, input }) => {
    // Get plugin
    const plugin = getVisiblePlugin(input.pluginId, ctx.organizationId!);

    // Check if plugin has MCP capability
    const manifest = plugin.manifest as HayPluginManifest;
    const capabilities = Array.isArray(manifest.capabilities) ? manifest.capabilities : [];

    if (!capabilities.includes("mcp")) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: `Plugin ${input.pluginId} does not have MCP capability`,
      });
    }

    // Get worker info
    const runnerService = getPluginRunnerService();
    const workerInfo = runnerService.getWorker(ctx.organizationId!, input.pluginId);

    if (!workerInfo) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: `Plugin ${input.pluginId} is not running. Please enable the plugin first.`,
      });
    }

    // Fetch and store tools
    try {
      await fetchAndStoreTools(workerInfo.port, ctx.organizationId!, input.pluginId);
      return { success: true, message: "Tools refreshed successfully" };
    } catch (error) {
      throw toClientError(error, "INTERNAL_SERVER_ERROR", "Failed to refresh tools");
    }
  });

/**
 * Get menu items from all plugins (system and organization-specific)
 */
export const getMenuItems = authenticatedProcedure.query(async ({ ctx }) => {
  const allPlugins = pluginManagerService.getAllPlugins();
  const userRole = ctx.user!.getRole();
  const menuItems: Array<{
    id: string;
    title: string;
    url: string;
    icon?: string;
    parent?: "settings" | "integrations" | "root";
    position?: number;
    pluginId: string;
    external?: boolean;
    roles?: string[];
  }> = [];

  // Get enabled instances for organization-specific plugins
  const instances = await pluginInstanceRepository.findByOrganization(ctx.organizationId!);
  const enabledPluginIds = new Set(instances.filter((i) => i.enabled).map((i) => i.pluginId));

  for (const plugin of allPlugins) {
    const manifest = plugin.manifest as HayPluginManifest;

    // Check if this is a system plugin (autoActivate) or an enabled organization plugin
    const isSystemPlugin = manifest.autoActivate === true;
    const isEnabledOrgPlugin = enabledPluginIds.has(plugin.id);

    if (!isSystemPlugin && !isEnabledOrgPlugin) {
      continue;
    }

    // Extract menu items from this plugin
    if (manifest.menuItems) {
      for (const item of manifest.menuItems) {
        menuItems.push({
          ...item,
          pluginId: plugin.pluginId,
        });
      }
    }
  }

  // Append custom menu items from CUSTOM_MENU env var
  const { config } = await import("@server/config/env");
  for (const item of config.customMenu.items) {
    if (!item.title || !item.url) continue;

    // Skip items restricted to specific roles that don't include the current user's role
    if (item.roles && item.roles.length > 0 && (!userRole || !item.roles.includes(userRole))) {
      continue;
    }

    menuItems.push({
      id: `custom-${item.title.toLowerCase().replace(/\s+/g, "-")}`,
      title: item.title,
      url: item.url,
      icon: item.icon,
      parent: (item.parent as "settings" | "integrations" | "root") || "root",
      position: item.position,
      pluginId: "__custom__",
      external: item.external || false,
      roles: item.roles,
    });
  }

  // Sort by position if provided
  menuItems.sort((a, b) => (a.position || 999) - (b.position || 999));

  return {
    items: menuItems,
  };
});

/**
 * Test MCP connection for a plugin
 */
export const testConnection = pluginManageProcedure
  .input(
    z.object({
      pluginId: z.string(),
    }),
  )
  .query(async ({ ctx, input }): Promise<PluginHealthCheckResult> => {
    logger.debug(
      { pluginId: input.pluginId, organizationId: ctx.organizationId },
      "Starting connection test",
    );

    const plugin = getVisiblePlugin(input.pluginId, ctx.organizationId!);

    const manifest = plugin.manifest as HayPluginManifest;
    logger.debug(
      { capabilities: manifest.capabilities, type: manifest.type },
      "Plugin manifest details",
    );

    // Check if plugin has MCP capabilities (support both TypeScript-first array and legacy object format)
    const hasMcpCapability = Array.isArray(manifest.capabilities)
      ? manifest.capabilities.includes("mcp")
      : !!manifest.capabilities?.mcp;

    if (!hasMcpCapability) {
      logger.debug({ pluginId: input.pluginId }, "Plugin does not have MCP capability");
      return {
        success: false,
        status: "unhealthy",
        message: "Plugin does not support MCP connections",
        testedAt: new Date(),
      };
    }

    logger.debug("Plugin has MCP capability");

    // Check if plugin instance exists and has configuration
    const instance = await pluginInstanceRepository.findByOrgAndPlugin(
      ctx.organizationId!,
      input.pluginId,
    );

    // Check if plugin requires authentication and if auth is configured
    // Use in-memory plugin metadata (more up-to-date than database)
    const authMethods = plugin.metadata?.authMethods;

    logger.debug(
      {
        exists: !!instance,
        enabled: instance?.enabled,
        hasConfig: !!instance?.config,
        hasAuthState: !!instance?.authState,
        configKeys: instance?.config ? Object.keys(instance.config) : [],
        authMethods: authMethods?.map((m: any) => ({ type: m.type, id: m.id })) || [],
      },
      "Plugin instance status",
    );

    if (!instance) {
      logger.debug("Plugin has no instance");
      return {
        success: false,
        status: "unconfigured",
        message: "Plugin is not configured for this organization",
        testedAt: new Date(),
      };
    }

    // Check if plugin requires authentication
    if (authMethods && authMethods.length > 0) {
      if (!hasPluginCredentials(instance)) {
        logger.debug("Plugin requires authentication but no credentials configured");
        return {
          success: false,
          status: "unconfigured",
          message: "Plugin requires authentication. Please configure your credentials.",
          testedAt: new Date(),
        };
      }
      logger.debug("Plugin has required credentials configured");
    }

    try {
      let mcpTools: any[] = [];

      // Start the worker if not already running
      logger.debug("Starting or getting existing worker");
      let worker;
      try {
        worker = await pluginManagerService.getOrStartWorker(ctx.organizationId!, input.pluginId);
        logger.debug({ port: worker.port, startedAt: worker.startedAt }, "Worker is running");
      } catch (workerStartError) {
        logger.error({ err: workerStartError }, "Failed to start worker for connection test");
        return {
          success: false,
          status: "unhealthy",
          message: `Failed to start plugin worker: ${workerStartError instanceof Error ? workerStartError.message : String(workerStartError)}`,
          testedAt: new Date(),
        };
      }

      if (worker && worker.port) {
        // Use shared fetchToolsFromWorker service - throws on error
        logger.debug({ port: worker.port, pluginId: input.pluginId }, "Fetching tools from worker");
        mcpTools = await fetchToolsFromWorker(worker.port, input.pluginId);
        logger.debug(
          { toolCount: mcpTools.length, pluginId: input.pluginId },
          "Fetched MCP tools from worker",
        );
        if (mcpTools.length > 0) {
          logger.debug({ toolNames: mcpTools.map((t: any) => t.name) }, "Available tool names");
        }
      } else {
        logger.debug({ pluginId: input.pluginId }, "No worker running for plugin");

        // Only use cached tools when there's no worker at all
        logger.debug("Checking for cached tools in database config");
        mcpTools = getToolsFromConfig(instance.config);
        logger.debug({ toolCount: mcpTools.length }, "Found cached tools in database");
        if (mcpTools.length > 0) {
          logger.debug({ toolNames: mcpTools.map((t: any) => t.name) }, "Cached tool names");
        }
      }

      // Verify tools are registered
      if (mcpTools.length === 0) {
        logger.debug("No tools found (neither from worker nor from database cache)");
        return {
          success: false,
          status: "unhealthy",
          message: "No MCP tools registered yet - plugin may still be initializing",
          testedAt: new Date(),
        };
      }

      // Only a health tool or a read-only tool without required parameters is
      // ever called; otherwise just check the worker responds.
      const testTool = pickHealthCheckTool(mcpTools);
      logger.debug({ toolName: testTool?.name }, "Testing MCP connection by calling tool");

      // Call the tool via worker or legacy MCP client
      if (worker && worker.port) {
        // Without a safe tool to call, just verify the worker is responding
        if (!testTool) {
          logger.debug("No safe read-only tool to call, skipping actual tool call");
          logger.debug("Worker is running and tools are available - marking as healthy");
          return {
            success: true,
            status: "healthy",
            message: `MCP server is healthy - worker running with ${mcpTools.length} tools available (no safe read-only tool to call)`,
            tools: mcpTools.map((t) => ({ name: t.name, description: t.description })),
            testedAt: new Date(),
          };
        }

        // Call tool via worker HTTP API (only if no required parameters)
        try {
          logger.debug("Calling tool with empty arguments for health check");
          const callResponse = await workerFetch(worker.port, "/mcp/call-tool", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              toolName: testTool.name,
              arguments: {}, // Empty args for health check
            }),
            signal: AbortSignal.timeout(10000), // 10 second timeout
          });

          if (!callResponse.ok) {
            const errorText = await callResponse.text();
            logger.debug({ httpStatus: callResponse.status, errorText }, "Tool call failed");
            return {
              success: false,
              status: "unhealthy",
              message: `MCP tool call failed: HTTP ${callResponse.status} - ${errorText}`,
              tools: mcpTools.map((t) => ({ name: t.name, description: t.description })),
              testedAt: new Date(),
            };
          }

          await callResponse.json();

          // Success - MCP server is responding
          logger.debug("Tool call succeeded - MCP server is healthy");
          return {
            success: true,
            status: "healthy",
            message: `MCP server is healthy - successfully called ${testTool.name}`,
            tools: mcpTools.map((t) => ({ name: t.name, description: t.description })),
            testedAt: new Date(),
          };
        } catch (testError: any) {
          logger.debug({ err: testError }, "Tool call failed with error");
          return {
            success: false,
            status: "unhealthy",
            message: `MCP tool call failed: ${testError.message}`,
            tools: mcpTools.map((t) => ({ name: t.name, description: t.description })),
            testedAt: new Date(),
          };
        }
      } else {
        // No worker - just return tools list as before (legacy behavior)
        return {
          success: true,
          status: "healthy",
          message: `Plugin has ${mcpTools.length} MCP tools registered (legacy mode - tool calling not tested)`,
          tools: mcpTools.map((t) => ({ name: t.name, description: t.description })),
          testedAt: new Date(),
        };
      }
    } catch (error) {
      let errorMessage = "Unknown error";
      let status: "unhealthy" | "unconfigured" = "unhealthy";

      if (error instanceof Error) {
        errorMessage = error.message;

        // Categorize error types
        if (errorMessage.includes("timeout") || errorMessage.includes("Connection timeout")) {
          errorMessage = "Connection timeout - verify server is accessible";
        } else if (
          errorMessage.includes("Authentication") ||
          errorMessage.includes("401") ||
          errorMessage.includes("403")
        ) {
          errorMessage = "Authentication failed - check credentials";
          status = "unconfigured";
        } else if (
          errorMessage.includes("Failed to start") ||
          errorMessage.includes("Process not available")
        ) {
          errorMessage = "Failed to start MCP server - check configuration";
        }
      }

      return {
        success: false,
        status,
        message: errorMessage,
        error: errorMessage,
        testedAt: new Date(),
      };
    }
  });

/**
 * Initiate OAuth authorization flow
 */
export const initiateOAuth = pluginManageProcedure
  .input(
    z.object({
      pluginId: z.string(),
      // External page to land on after the callback (e.g. the Shopify admin app
      // page that started the connect). Origin must be allowlisted, deny by default.
      returnTo: z.string().url().max(2048).optional(),
    }),
  )
  .mutation(async ({ ctx, input }) => {
    if (input.returnTo && !isAllowedConnectReturn(input.returnTo)) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "returnTo origin is not allowlisted for connect handshakes",
      });
    }

    const { authorizationUrl, state, binding } = await oauthService.initiateOAuth(
      input.pluginId,
      ctx.organizationId!,
      ctx.user!.id,
      input.returnTo,
    );
    // The callback completes only in the browser that receives this cookie.
    oauthService.setBindingCookie(ctx.res, state, binding);

    return {
      authorizationUrl,
      state,
    };
  });

/**
 * Complete an OAuth connection from a code obtained client-side (Meta Embedded
 * Signup). The code is exchanged synchronously (30 s TTL); `extras` are
 * untrusted hints forwarded to the plugin's onConnected hook.
 */
export const completeOAuthWithCode = pluginManageProcedure
  .input(
    z.object({
      pluginId: z.string(),
      code: z.string().min(1).max(2048),
      extras: z
        .record(z.string(), z.union([z.string().max(512), z.number(), z.boolean(), z.null()]))
        .optional(),
    }),
  )
  .mutation(async ({ ctx, input }) => {
    const reportStoreConnected = await watchStoreConnection(
      ctx.organizationId!,
      ctx.user?.id,
      input.pluginId,
    );
    const result = await oauthService.completeWithCode(
      ctx.organizationId!,
      input.pluginId,
      input.code,
      input.extras,
    );
    await reportStoreConnected();
    await auditLogService.record({
      userId: ctx.user?.id,
      organizationId: ctx.organizationId,
      action: "plugin.credentials.update",
      resource: "plugin",
      changes: { pluginId: input.pluginId, oauthConnected: true },
      ipAddress: ctx.ipAddress,
      userAgent: ctx.userAgent,
    });
    return result;
  });

const PLUGIN_UI_PATH_PATTERN = /^\/ui\/[a-z0-9/-]*$/;
const PLUGIN_UI_ROUTE_TIMEOUT_MS = 15000;

/**
 * Whether `path` is a worker `/ui/*` route a plugin settings UI may call.
 * Lowercase only, no traversal and no empty segments.
 */
export function isPluginUiPath(path: string): boolean {
  return PLUGIN_UI_PATH_PATTERN.test(path) && !path.includes("..") && !path.includes("//");
}

export interface PluginUiRouteInput {
  pluginId: string;
  method: "GET" | "POST";
  path: string;
  body?: Record<string, unknown>;
}

/**
 * Forward a plugin settings UI call to the org's own worker. The instance must
 * exist and be enabled for `organizationId`; the worker is started on demand.
 */
export async function forwardPluginUiRoute(
  organizationId: string,
  input: PluginUiRouteInput,
): Promise<{ status: number; data: unknown }> {
  if (!isPluginUiPath(input.path)) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "Invalid plugin UI path" });
  }

  const instance = await pluginInstanceRepository.findByOrgAndPlugin(
    organizationId,
    input.pluginId,
  );
  if (!instance) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: `Plugin ${input.pluginId} is not configured for this organization`,
    });
  }
  if (!instance.enabled) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: `Plugin ${input.pluginId} is disabled`,
    });
  }

  const worker = await pluginManagerService.startPluginWorker(organizationId, input.pluginId);

  const abortController = new AbortController();
  const timeoutId = setTimeout(() => abortController.abort(), PLUGIN_UI_ROUTE_TIMEOUT_MS);
  let response: Response;
  try {
    response = await workerFetch(worker.port, input.path, {
      method: input.method,
      headers: input.method === "POST" ? { "Content-Type": "application/json" } : undefined,
      body: input.method === "POST" ? JSON.stringify(input.body ?? {}) : undefined,
      signal: abortController.signal,
    });
  } catch (error: unknown) {
    clearTimeout(timeoutId);
    const isTimeout = error instanceof Error && error.name === "AbortError";
    logger.warn(
      { pluginId: input.pluginId, path: input.path, timeout: isTimeout },
      "Plugin UI route request failed",
    );
    if (isTimeout) {
      throw new TRPCError({
        code: "TIMEOUT",
        message: `Plugin UI route timed out (>${PLUGIN_UI_ROUTE_TIMEOUT_MS / 1000}s)`,
      });
    }
    throw new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message: "Plugin worker is unreachable",
    });
  }

  let data: unknown = null;
  try {
    const text = await response.text();
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  } finally {
    clearTimeout(timeoutId);
  }

  logger.debug(
    { pluginId: input.pluginId, path: input.path, status: response.status },
    "Plugin UI route forwarded",
  );
  return { status: response.status, data };
}

/**
 * Let a plugin settings UI call its own worker's `/ui/*` routes, scoped to the
 * caller's organization. A mutation even for GET so it is never cached/batched
 * as a query. The public plugin proxy refuses `/ui/*`.
 */
export const callPluginUiRoute = pluginManageProcedure
  .input(
    z.object({
      pluginId: z.string(),
      method: z.enum(["GET", "POST"]),
      path: z.string().max(256).refine(isPluginUiPath, "Invalid plugin UI path"),
      body: z.record(z.string(), z.unknown()).optional(),
    }),
  )
  .mutation(async ({ ctx, input }) => {
    return forwardPluginUiRoute(ctx.organizationId!, input);
  });

/**
 * Check if OAuth is available for a plugin
 */
export const isOAuthAvailable = pluginReadProcedure
  .input(
    z.object({
      pluginId: z.string(),
    }),
  )
  .query(async ({ ctx, input }) => {
    const plugin = pluginManagerService.getPlugin(input.pluginId);
    if (!plugin) {
      return { available: false };
    }

    // Get plugin instance to check if credentials are configured
    const instance = await pluginInstanceRepository.findByOrgAndPlugin(
      ctx.organizationId!,
      input.pluginId,
    );

    // Check if plugin has OAuth2 registered in metadata
    let oauthAvailable = false;
    let oauthConfigured = false;

    if (plugin.metadata?.authMethods) {
      const oauth2Method = plugin.metadata.authMethods.find(
        (method: AuthMethodDescriptor) => method.type === "oauth2",
      );
      if (oauth2Method) {
        oauthAvailable = true;

        // Check if OAuth credentials are configured
        if (instance && oauth2Method.clientId && oauth2Method.clientSecret) {
          const decryptedConfig = instance.config ? decryptConfig(instance.config) : {};

          const hasClientId = !!(
            decryptedConfig[oauth2Method.clientId] ||
            instance.authState?.credentials?.[oauth2Method.clientId]
          );
          const hasClientSecret = !!(
            decryptedConfig[oauth2Method.clientSecret] ||
            instance.authState?.credentials?.[oauth2Method.clientSecret]
          );

          oauthConfigured = hasClientId && hasClientSecret;
        }
      }
    }

    // OAuth is only available if both registered AND configured
    return { available: oauthAvailable && oauthConfigured };
  });

/**
 * Get OAuth connection status
 */
export const getOAuthStatus = pluginReadProcedure
  .input(
    z.object({
      pluginId: z.string(),
    }),
  )
  .query(async ({ ctx, input }) => {
    return await oauthService.getConnectionStatus(ctx.organizationId!, input.pluginId);
  });

/**
 * Revoke OAuth connection
 */
export const revokeOAuth = pluginManageProcedure
  .input(
    z.object({
      pluginId: z.string(),
    }),
  )
  .mutation(async ({ ctx, input }) => {
    await oauthService.revokeOAuth(ctx.organizationId!, input.pluginId);
    await auditLogService.record({
      userId: ctx.user?.id,
      organizationId: ctx.organizationId,
      action: "plugin.credentials.update",
      resource: "plugin",
      changes: { pluginId: input.pluginId, oauthRevoked: true },
      ipAddress: ctx.ipAddress,
      userAgent: ctx.userAgent,
    });
    return { success: true };
  });

/**
 * Validate auth credentials
 *
 * Calls the plugin worker's /validate-auth endpoint to validate credentials
 */
export const validateAuth = pluginManageProcedure
  .input(
    z.object({
      pluginId: z.string(),
      authState: z.object({
        methodId: z.string(),
        credentials: z.record(z.string(), z.any()),
      }),
    }),
  )
  .mutation(async ({ ctx, input }) => {
    assertNoEncryptedValues(input.authState.credentials);
    getVisiblePlugin(input.pluginId, ctx.organizationId!);

    // Get or start worker
    const worker = await pluginManagerService.getOrStartWorker(ctx.organizationId!, input.pluginId);

    // Call plugin's validation endpoint with timeout
    // Runner exposes: POST /validate-auth
    const abortController = new AbortController();
    const timeoutId = setTimeout(() => abortController.abort(), 10000); // 10 second timeout

    try {
      const response = await workerFetch(worker.port, "/validate-auth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          authState: input.authState,
        }),
        signal: abortController.signal,
      });

      clearTimeout(timeoutId);

      if (!response.ok) {
        throw new Error("Validation request failed");
      }

      const result = await response.json();

      // Return validation result
      return {
        valid: result.valid,
        error: result.error,
      };
    } catch (error) {
      clearTimeout(timeoutId);
      if ((error as any).name === "AbortError") {
        return {
          valid: false,
          error: "Validation timeout (>10s)",
        };
      }
      throw error;
    }
  });

/**
 * Resolve a locale against a plugin's available i18n keys, tolerating region
 * mismatches: "pt-BR" matches a plugin's "pt" file and vice versa. Falls back
 * to "en" when the language has no match at all.
 */
function resolvePluginLocale<T>(i18n: Record<string, T>, locale: string): T | undefined {
  if (i18n[locale]) return i18n[locale];
  const language = locale.split("-")[0];
  if (i18n[language]) return i18n[language];
  const regionalVariant = Object.keys(i18n).find((key) => key.split("-")[0] === language);
  if (regionalVariant) return i18n[regionalVariant];
  return i18n["en"];
}

/**
 * Get plugin translations for a given locale
 *
 * Returns i18n data for all plugins that have translations available.
 * Used by the frontend to merge plugin translations into Vue I18n at runtime.
 */
export const getPluginTranslations = authenticatedProcedure
  .input(z.object({ locale: z.string() }))
  .query(async ({ ctx, input }) => {
    // Only return translations for plugins the current org has actually
    // enabled — this powers tool labels in the playbook editor, agent
    // configuration, etc. Returning every filesystem-discovered plugin made
    // the UI list tools the org can't use.
    const instances = await pluginInstanceRepository.findByOrganization(ctx.organizationId!);
    const enabledPluginIds = new Set(
      instances
        .filter((i) => i.enabled)
        .map((i) => i.plugin?.pluginId)
        .filter(Boolean) as string[],
    );

    const translations: Record<string, unknown> = {};

    for (const plugin of pluginManagerService.getAllPlugins()) {
      if (!enabledPluginIds.has(plugin.pluginId)) continue;
      const manifest = plugin.manifest as HayPluginManifest;
      if (!manifest.i18n) continue;
      const localeData = resolvePluginLocale(manifest.i18n, input.locale);
      if (localeData) {
        translations[plugin.pluginId] = localeData;
      }
    }

    return translations;
  });

/**
 * Short-lived URLs of a plugin's UI bundle (`ui.js`, `style.css`) for the
 * caller's organization. The `/plugins/ui/*` route serves nothing without one.
 */
export const getPluginUiAssetUrls = pluginReadProcedure
  .input(z.object({ pluginId: z.string() }))
  .query(async ({ ctx, input }) => {
    const plugin = await pluginRegistryRepository.findByPluginId(input.pluginId);
    if (!plugin || !(await canOrganizationLoadPluginUI(plugin, ctx.organizationId!))) {
      throw new TRPCError({ code: "NOT_FOUND", message: `Plugin ${input.pluginId} not found` });
    }
    return {
      script: signPluginUiUrl(plugin.pluginId, "ui.js", ctx.organizationId!),
      style: signPluginUiUrl(plugin.pluginId, "style.css", ctx.organizationId!),
    };
  });
