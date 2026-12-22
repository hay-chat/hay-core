import { type FindManyOptions } from "typeorm";
import type { DeepPartial, QueryDeepPartialEntity, Repository } from "typeorm";
import { BaseRepository } from "./base.repository";
import { PluginInstance, type ChannelHealth } from "@server/entities/plugin-instance.entity";
import { pluginRegistryRepository } from "./plugin-registry.repository";
import { encryptConfig, type ConfigSchema } from "@server/lib/auth/utils/encryption";
import type { HayPluginManifest } from "@server/types/plugin.types";
import type { AuthState } from "@server/types/plugin-sdk.types";

/**
 * The partial-entity shape accepted by TypeORM's `Repository.update`. Derived
 * from the public `Repository` API so we don't reach into TypeORM's internal
 * `query-builder/QueryPartialEntity` module (not exported in the package
 * `exports` map).
 */
type PluginInstanceUpdate = Parameters<Repository<PluginInstance>["update"]>[1];

/**
 * Narrow an entity-shaped partial to TypeORM's update payload type.
 *
 * TypeORM's `QueryDeepPartialEntity` recursively deep-partials nested objects
 * and unions every leaf with `(() => string)`. That mangles the structured
 * `jsonb` columns (`config`, `authState`) — e.g. it rejects a valid
 * `Record<string, unknown>` config because the nested leaf shape no longer
 * matches. `DeepPartial<PluginInstance>` is the type that actually describes
 * our update payloads (it keeps jsonb values whole), so we accept that and
 * assert across to the update type at a single, documented boundary. The two
 * types describe partial column writes of the same entity, so the runtime
 * object is identical — the cast is safe.
 */
function toUpdatePayload(fields: DeepPartial<PluginInstance>): PluginInstanceUpdate {
  return fields as PluginInstanceUpdate;
}

/** Config key holding the store addresses a plugin reported (storefront.setDomains). */
const STOREFRONT_DOMAINS_KEY = "storefrontDomains";

export class PluginInstanceRepository extends BaseRepository<PluginInstance> {
  constructor() {
    super(PluginInstance);
    // Repository will be lazily initialized by BaseRepository
  }

  async findByOrgAndPlugin(
    organizationId: string,
    pluginId: string,
  ): Promise<PluginInstance | null> {
    // First, resolve the string plugin ID to a UUID by looking up the plugin registry
    const pluginRegistry = await pluginRegistryRepository.findByPluginId(pluginId);
    if (!pluginRegistry) {
      return null;
    }

    return this.getRepository().findOne({
      where: { organizationId, pluginId: pluginRegistry.id },
      relations: { plugin: true },
      cache: false, // Disable cache to always get fresh data
    });
  }

  override async findByOrganization(organizationId: string): Promise<PluginInstance[]> {
    return this.getRepository().find({
      where: { organizationId },
      relations: { plugin: true },
      order: { createdAt: "ASC" },
    });
  }

  async findAll(options?: FindManyOptions<PluginInstance>): Promise<PluginInstance[]> {
    return this.getRepository().find(options);
  }

  async findEnabledByOrganization(organizationId: string): Promise<PluginInstance[]> {
    return this.getRepository().find({
      where: { organizationId, enabled: true },
      relations: { plugin: true },
    });
  }

  async findRunningInstances(): Promise<PluginInstance[]> {
    return this.getRepository().find({
      where: { running: true },
      relations: { plugin: true, organization: true },
    });
  }

  async findOAuthInstances(): Promise<PluginInstance[]> {
    return this.getRepository().find({
      where: { authMethod: "oauth" },
      relations: { plugin: true, organization: true },
    });
  }

  /**
   * Find every enabled plugin instance whose manifest declares a given
   * capability. The capability lives in the JSONB manifest column, so we
   * fetch enabled rows and filter in JS. Used by scheduled jobs that fan out
   * across orgs by capability (e.g. product source re-sync).
   */
  async findEnabledInstancesByCapability(capability: string): Promise<PluginInstance[]> {
    const rows = await this.getRepository().find({
      where: { enabled: true },
      relations: { plugin: true, organization: true },
    });
    return rows.filter((instance) => {
      // Stored manifests use the flat registry form where `capabilities` is a
      // string[] (see RegistryManifest), which doesn't overlap the structured
      // HayPluginManifest type on the entity — cast through unknown.
      const manifest = instance.plugin?.manifest as unknown as
        { capabilities?: string[] } | undefined;
      return Array.isArray(manifest?.capabilities) && manifest!.capabilities!.includes(capability);
    });
  }

  async findByPlugin(pluginRegistryId: string): Promise<PluginInstance[]> {
    return this.getRepository().find({
      where: { pluginId: pluginRegistryId },
      relations: { plugin: true, organization: true },
    });
  }

  async updateStatus(id: string, status: PluginInstance["status"], error?: string): Promise<void> {
    const updates: DeepPartial<PluginInstance> = { status };

    if (status === "running") {
      updates.running = true;
      updates.lastStartedAt = new Date();
    } else if (status === "stopped") {
      updates.running = false;
      updates.lastStoppedAt = new Date();
      updates.processId = undefined;
    } else if (status === "error") {
      updates.running = false;
      updates.lastError = error;
    }

    await this.getRepository().update(id, toUpdatePayload(updates));
  }

  async updateProcessId(id: string, processId: string | null): Promise<void> {
    await this.getRepository().update(id, {
      processId: processId || undefined,
    });
  }

  async updateConfig(id: string, config: Record<string, unknown>): Promise<void> {
    // Get the plugin instance with its registry to access the manifest
    const instance = await this.getRepository().findOne({
      where: { id },
      relations: { plugin: true },
    });

    if (!instance) {
      throw new Error(`Plugin instance ${id} not found`);
    }

    const manifest = instance.plugin.manifest as HayPluginManifest;
    // Use metadata for SDK, fallback to manifest for legacy
    const configSchema = (instance.plugin.metadata?.configSchema ||
      manifest.configSchema ||
      {}) as ConfigSchema;

    // Encrypt sensitive fields before storing
    const encryptedConfig = encryptConfig(config, configSchema);

    await this.getRepository().update(id, toUpdatePayload({ config: encryptedConfig }));
  }

  async incrementRestartCount(id: string): Promise<void> {
    await this.getRepository().increment({ id }, "restartCount", 1);
  }

  async updateHealthCheck(
    id: string,
    status: "healthy" | "unhealthy" | "unknown" = "healthy",
  ): Promise<void> {
    await this.getRepository().update(id, {
      lastHealthCheck: new Date(),
      healthStatus: status,
    });
  }

  async updateChannelHealth(id: string, channelHealth: ChannelHealth): Promise<void> {
    await this.getRepository().update(id, {
      channelHealth,
    } as QueryDeepPartialEntity<PluginInstance>);
  }

  /**
   * Replace the addresses of the store this instance is connected to. Kept in
   * the instance config next to the MCP servers core also manages there, and
   * written in one statement so a config save at the same time loses nothing.
   */
  async setStorefrontDomains(id: string, domains: string[]): Promise<void> {
    await this.getRepository()
      .createQueryBuilder()
      .update(PluginInstance)
      .set({
        config: () =>
          `jsonb_set(COALESCE(config, '{}'::jsonb), '{${STOREFRONT_DOMAINS_KEY}}', CAST(:domains AS jsonb))`,
      })
      .where("id = :id", { id })
      .setParameter("domains", JSON.stringify(domains))
      .execute();
  }

  /** Store addresses reported by the organization's enabled plugins. */
  async findStorefrontDomains(organizationId: string): Promise<string[]> {
    const instances = await this.getRepository().find({
      where: { organizationId, enabled: true },
      select: { id: true, config: true },
    });
    return instances.flatMap((instance) => {
      const domains = instance.config?.[STOREFRONT_DOMAINS_KEY];
      return Array.isArray(domains)
        ? domains.filter((d): d is string => typeof d === "string" && !d.includes("*"))
        : [];
    });
  }

  async upsertInstance(
    organizationId: string,
    pluginId: string,
    data: Partial<PluginInstance>,
  ): Promise<PluginInstance> {
    // First, resolve the string plugin ID to a UUID by looking up the plugin registry
    const pluginRegistry = await pluginRegistryRepository.findByPluginId(pluginId);
    if (!pluginRegistry) {
      throw new Error(`Plugin ${pluginId} not found in registry`);
    }

    // If config is provided, encrypt sensitive fields
    if (data.config) {
      const manifest = pluginRegistry.manifest as HayPluginManifest;
      // Use metadata for SDK, fallback to manifest for legacy
      const configSchema = (pluginRegistry.metadata?.configSchema ||
        manifest.configSchema ||
        {}) as ConfigSchema;
      data.config = encryptConfig(data.config, configSchema);
    }

    const existing = await this.getRepository().findOne({
      where: { organizationId, pluginId: pluginRegistry.id },
      relations: { plugin: true },
    });

    if (existing) {
      await this.getRepository().update(
        existing.id,
        toUpdatePayload({
          ...data,
          updatedAt: new Date(),
        }),
      );
      return (await this.findById(existing.id))!;
    } else {
      const entity = this.getRepository().create({
        ...data,
        organizationId,
        pluginId: pluginRegistry.id,
      } as PluginInstance);
      return await this.getRepository().save(entity);
    }
  }

  async enablePlugin(
    organizationId: string,
    pluginId: string,
    config?: Record<string, unknown>,
  ): Promise<PluginInstance> {
    // Get the plugin registry to access the manifest
    const pluginRegistry = await pluginRegistryRepository.findByPluginId(pluginId);
    if (!pluginRegistry) {
      throw new Error(`Plugin ${pluginId} not found in registry`);
    }

    const manifest = pluginRegistry.manifest as HayPluginManifest;
    // Use metadata for SDK, fallback to manifest for legacy
    const configSchema = (pluginRegistry.metadata?.configSchema ||
      manifest.configSchema ||
      {}) as ConfigSchema;

    // Encrypt sensitive fields before storing
    const encryptedConfig = config ? encryptConfig(config, configSchema) : undefined;

    return this.upsertInstance(organizationId, pluginId, {
      enabled: true,
      config: encryptedConfig,
    });
  }

  async disablePlugin(organizationId: string, pluginId: string): Promise<void> {
    const instance = await this.findByOrgAndPlugin(organizationId, pluginId);
    if (instance) {
      await this.update(instance.id, organizationId, {
        enabled: false,
        running: false,
        processId: undefined,
        status: "stopped",
      });
    }
  }

  /**
   * Update auth state for a plugin instance
   * Uses .save() to trigger TypeORM transformers for encryption
   */
  async updateAuthState(instanceId: string, orgId: string, authState: AuthState): Promise<void> {
    // Use .findOne() and .save() to ensure transformers run
    const instance = await this.getRepository().findOne({
      where: { id: instanceId, organizationId: orgId },
    });

    if (!instance) {
      throw new Error(`Plugin instance ${instanceId} not found for organization ${orgId}`);
    }

    instance.authState = authState;
    // Set authMethod based on methodId pattern (e.g., "hubspot-oauth" -> "oauth")
    instance.authMethod = authState.methodId.includes("oauth") ? "oauth" : "api_key";
    instance.authValidatedAt = new Date();

    await this.getRepository().save(instance);
  }

  /**
   * Clear stored auth for an instance (OAuth disconnect / revoke).
   *
   * Writes SQL NULL explicitly: TypeORM's `.update()` IGNORES `undefined`, so
   * clearing with `{ authState: undefined }` is a silent no-op — the credentials
   * would persist and the connection would still report "connected".
   */
  async clearAuthState(instanceId: string, orgId: string): Promise<void> {
    await this.getRepository().update(
      { id: instanceId, organizationId: orgId },
      toUpdatePayload({
        authState: null,
        authMethod: null,
        authValidatedAt: null,
        updatedAt: new Date(),
      } as unknown as DeepPartial<PluginInstance>),
    );
  }

  /**
   * Get auth state for a plugin instance
   */
  async getAuthState(orgId: string, pluginId: string): Promise<AuthState | null> {
    const instance = await this.findByOrgAndPlugin(orgId, pluginId);
    return instance?.authState || null;
  }

  /**
   * Update org-scoped runtime state
   */
  async updateRuntimeState(
    instanceId: string,
    runtimeState: "stopped" | "starting" | "ready" | "degraded" | "error",
    error?: string,
  ): Promise<void> {
    const updates: PluginInstanceUpdate = {
      runtimeState,
      updatedAt: new Date(),
    };

    if (runtimeState === "starting") {
      updates.lastStartedAt = new Date();
    }

    if (runtimeState === "error" && error) {
      updates.lastError = error;
    }

    // Clear error when transitioning to ready (writes SQL NULL)
    if (runtimeState === "ready") {
      updates.lastError = null;
    }

    await this.getRepository().update(instanceId, updates);
  }
}

export const pluginInstanceRepository = new PluginInstanceRepository();
