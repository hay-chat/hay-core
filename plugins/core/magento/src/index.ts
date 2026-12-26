import { defineHayPlugin } from "@hay/plugin-sdk";

/** D6-9 per-store stale-tracking thresholds → MCP env (the MCP falls back to 5/10). */
function staleTrackingEnv(config: {
  getOptional: <T = unknown>(key: string) => T | undefined;
}): Record<string, string> {
  const env: Record<string, string> = {};
  const domestic = config.getOptional<number | string>("staleTrackingDomesticDays");
  const international = config.getOptional<number | string>("staleTrackingInternationalDays");
  if (domestic !== undefined && domestic !== null && domestic !== "") {
    env.STALE_TRACKING_DOMESTIC_DAYS = String(domestic);
  }
  if (international !== undefined && international !== null && international !== "") {
    env.STALE_TRACKING_INTERNATIONAL_DAYS = String(international);
  }
  return env;
}

/**
 * Magento Plugin
 *
 * Connects a Magento 2 store so the agent can find a customer's orders, track
 * shipments, cancel or re-route unshipped orders, issue refunds (credit memos)
 * and answer product/stock questions — one semantic tool per support action
 * (see mcp/README.md), not one tool per REST endpoint.
 *
 * Spawns a local Node MCP server (./mcp/index.js) that calls the Magento REST
 * API with the integration token.
 */
export default defineHayPlugin((globalCtx) => ({
  name: "Magento",

  /**
   * Global initialization - register config and auth methods
   */
  onInitialize(ctx) {
    globalCtx.logger.info("Initializing Magento plugin");

    // Register configuration fields
    ctx.register.config({
      baseUrl: {
        type: "string",
        label: "Magento Base URL",
        description: "Your Magento 2 REST API base URL (e.g., https://yourdomain.com/rest/V1)",
        required: true,
        encrypted: false,
      },
      apiToken: {
        type: "string",
        label: "API Token",
        description:
          "Magento integration access token (System > Integrations) with access to Sales, Catalog and Customers",
        required: true,
        encrypted: true,
      },
      staleTrackingDomesticDays: {
        type: "number",
        label: "Stale tracking: domestic (days)",
        description:
          "Treat a domestic shipment as stuck when its tracking has not moved for more than " +
          "this many days.",
        default: 5,
      },
      staleTrackingInternationalDays: {
        type: "number",
        label: "Stale tracking: international (days)",
        description:
          "Treat an international shipment as stuck when its tracking has not moved for more " +
          "than this many days.",
        default: 10,
      },
    });

    // Register API Key authentication (uses apiToken field)
    ctx.register.auth.apiKey({
      id: "magento-apikey",
      label: "Magento API Token",
      configField: "apiToken",
    });

    globalCtx.logger.info("Magento plugin config and auth methods registered");
  },

  /**
   * Validate authentication credentials
   */
  async onValidateAuth(ctx) {
    ctx.logger.info("Validating Magento credentials");

    const baseUrl = ctx.config.get<string>("baseUrl");
    const apiToken = ctx.config.get<string>("apiToken");

    // Basic validation
    if (!baseUrl || !apiToken) {
      throw new Error("Base URL and API token are required");
    }

    // Validate base URL format
    let url: URL;
    try {
      url = new URL(baseUrl);
    } catch {
      throw new Error(
        "Invalid base URL format - must be a valid URL (e.g., https://yourdomain.com/rest/V1)",
      );
    }
    if (url.protocol !== "https:") {
      throw new Error("Base URL must start with https://");
    }

    // Test actual Magento API connection by fetching store config
    try {
      const testUrl = `${baseUrl}/store/storeConfigs`;

      const response = await fetch(testUrl, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${apiToken}`,
          "Content-Type": "application/json",
        },
      });

      if (!response.ok) {
        ctx.logger.error("Magento API authentication failed", { status: response.status });

        if (response.status === 401) {
          throw new Error("Invalid API token - please check your credentials");
        } else if (response.status === 404) {
          throw new Error("Magento REST API not found - please verify the base URL is correct");
        } else {
          throw new Error(`API request failed with status ${response.status}`);
        }
      }

      ctx.logger.info("Magento credentials validated successfully");
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      ctx.logger.error("Failed to validate Magento credentials", { error: message });

      if (
        message.includes("credentials") ||
        message.includes("not found") ||
        message.includes("API request failed")
      ) {
        throw error;
      }
      throw new Error(`Failed to connect to Magento: ${message}`);
    }
  },

  /**
   * Org runtime initialization - start local MCP server
   */
  async onStart(ctx) {
    ctx.logger.info("Starting Magento plugin for org", { orgId: ctx.org.id });

    // Check if credentials are configured before starting MCP server
    const baseUrl = ctx.config.getOptional<string>("baseUrl");
    const apiToken = ctx.config.getOptional<string>("apiToken");

    if (!baseUrl || !apiToken) {
      ctx.logger.info(
        "Magento credentials not configured - plugin is enabled but MCP tools are not available. " +
          "Please configure your Magento credentials in the plugin settings.",
      );
      return;
    }

    if (!URL.canParse(baseUrl) || new URL(baseUrl).protocol !== "https:") {
      ctx.logger.warn(
        "Magento Base URL is not a valid https:// URL - MCP tools are not available. " +
          "Update it in the plugin settings.",
      );
      return;
    }

    try {
      // Start local MCP server with credentials using SDK's stdio method
      await ctx.mcp.startLocalStdio({
        id: "magento-mcp",
        command: "node",
        args: ["index.js"],
        cwd: "./mcp",
        env: {
          MAGENTO_BASE_URL: baseUrl,
          MAGENTO_API_TOKEN: apiToken,
          ...staleTrackingEnv(ctx.config),
        },
      });

      ctx.logger.info("Magento local MCP server started successfully");
    } catch (error) {
      ctx.logger.error("Failed to start Magento MCP server:", error);
      throw error;
    }
  },

  /**
   * Config update handler
   */
  async onConfigUpdate(ctx) {
    ctx.logger.info("Magento plugin config updated");
    // Config changes will take effect on next restart
  },

  /**
   * Disable handler - cleanup
   */
  async onDisable(ctx) {
    ctx.logger.info("Magento plugin disabled for org", { orgId: ctx.org.id });
    // MCP servers are stopped automatically by the SDK
  },
}));
