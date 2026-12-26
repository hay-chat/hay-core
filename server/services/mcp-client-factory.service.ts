import type { MCPClient } from "./mcp-client.interface";
import { LocalHTTPMCPClient } from "./local-http-mcp-client.service";
import { pluginRegistryRepository } from "../repositories/plugin-registry.repository";
import { createLogger } from "@server/lib/logger";

const logger = createLogger("mcp-factory");

/**
 * Factory for creating MCP clients.
 *
 * All plugins use HTTP communication via the SDK runner, which also proxies
 * hosted MCP servers.
 */
export class MCPClientFactory {
  /**
   * Create an MCP client for a plugin instance
   */
  static async createClient(organizationId: string, pluginId: string): Promise<MCPClient> {
    const plugin = await pluginRegistryRepository.findByPluginId(pluginId);
    if (!plugin) {
      throw new Error(`Plugin ${pluginId} not found`);
    }

    logger.debug({ organizationId }, `Creating local HTTP MCP client for plugin ${pluginId}`);

    return new LocalHTTPMCPClient(organizationId, pluginId);
  }
}
