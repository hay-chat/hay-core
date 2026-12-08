/**
 * The `store_connected` activation event: an organization connects a store platform.
 *
 * A store platform is any plugin listed under the "commerce" marketplace section, so core
 * never names a plugin. Connecting happens in several places (enabling the plugin, saving
 * its settings, finishing OAuth), so each of them takes a snapshot before its change and
 * reports after it: the event fires once, on the change that takes the plugin from not
 * connected to connected.
 *
 * "Connected" means enabled, plus stored and validated credentials when the plugin has an
 * auth step. A plugin without one counts once it is enabled with its settings saved; that
 * is not proof the store answers.
 *
 * @module services/store-connection-events
 */

import { pluginInstanceRepository } from "@server/repositories/plugin-instance.repository";
import { pluginManagerService } from "@server/services/plugin-manager.service";
import { captureEvent, isTelemetryEnabled } from "@server/lib/telemetry";
import { createLogger } from "@server/lib/logger";
import type { PluginInstance } from "@server/entities/plugin-instance.entity";

const logger = createLogger("store-connection-events");

const noop = async (): Promise<void> => undefined;

function isStorePlugin(pluginId: string): boolean {
  return pluginManagerService.getPlugin(pluginId)?.manifest?.marketplaceCategory === "commerce";
}

function hasAuthStep(pluginId: string): boolean {
  const capabilities = pluginManagerService.getPlugin(pluginId)?.manifest?.capabilities;
  return Array.isArray(capabilities) && capabilities.includes("auth");
}

function isConnected(instance: PluginInstance, pluginId: string): boolean {
  return instance.enabled && (!hasAuthStep(pluginId) || !!instance.authValidatedAt);
}

/** Ids of the organization's connected store plugins. */
async function connectedStores(organizationId: string): Promise<Set<string>> {
  const instances = await pluginInstanceRepository.findByOrganization(organizationId);
  const connected = new Set<string>();
  for (const instance of instances) {
    const pluginId = instance.plugin?.pluginId;
    if (pluginId && isStorePlugin(pluginId) && isConnected(instance, pluginId)) {
      connected.add(pluginId);
    }
  }
  return connected;
}

/**
 * Call before a change that may connect `pluginId`, then call the returned function after
 * it. Reports `store_connected` when the change connected a store that was not connected
 * before. Never throws, and does nothing (no lookups) without telemetry, without a user,
 * or for a plugin that is not a store.
 */
export async function watchStoreConnection(
  organizationId: string,
  userId: string | null | undefined,
  pluginId: string,
): Promise<() => Promise<void>> {
  if (!userId || !isTelemetryEnabled() || !isStorePlugin(pluginId)) {
    return noop;
  }

  let before: Set<string>;
  try {
    before = await connectedStores(organizationId);
  } catch (error) {
    logger.warn({ err: error, pluginId }, "Could not read store connections before the change");
    return noop;
  }
  if (before.has(pluginId)) {
    return noop;
  }

  return async () => {
    try {
      const after = await connectedStores(organizationId);
      if (!after.has(pluginId)) {
        return;
      }
      captureEvent("store_connected", {
        userId,
        organizationId,
        properties: { platform: pluginId, first_store: before.size === 0 },
      });
    } catch (error) {
      logger.warn({ err: error, pluginId }, "Could not report store_connected");
    }
  };
}
