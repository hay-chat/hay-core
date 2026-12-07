import type { ChannelRendering } from "@server/lib/channel-rendering";
import type { EgressEntry } from "../plugin-host/egress-policy";
import type { InactivityTiming } from "@server/lib/inactivity-timing";
import type { CredentialDeclaration } from "@server/lib/plugin-credentials";
import type { PluginSetupHints } from "@server/types/setup.types";

export interface PluginNetwork {
  egress?: EgressEntry[];
}

/** Marketplace sections a plugin can list itself under (package.json hay-plugin.marketplaceCategory). */
export const MARKETPLACE_CATEGORIES = [
  "channels",
  "commerce",
  "payments",
  "shipping",
  "crm",
  "knowledge",
  "booking",
  "security",
] as const;
export type MarketplaceCategory = (typeof MARKETPLACE_CATEGORIES)[number];

export interface HayPluginManifest {
  id: string;
  name: string;
  description: string;
  version: string;
  type: Array<
    | "mcp-connector"
    | "retriever"
    | "playbook"
    | "document_importer"
    | "channel"
    | "system"
    | "products"
  >;
  entry: string;
  channel?: string; // For channel-type plugins: which conversation channel this plugin handles (e.g., "whatsapp")
  /** What a channel can show (D13-12): see server/lib/channel-rendering.ts. */
  rendering?: ChannelRendering;
  /** When a silent customer is checked in on and closed: see server/lib/inactivity-timing.ts. */
  inactivity?: InactivityTiming;
  autoActivate?: boolean;
  /** When in-app setup should suggest this plugin, and what it can do for customers. */
  setup?: PluginSetupHints;
  /** Marketplace section. Plugins without one are listed under "Other". */
  marketplaceCategory?: MarketplaceCategory;
  /** The plugin's setup guide (package.json homepage), when it is an https URL. */
  homepage?: string;
  /** Enabled automatically for newly created organizations (package.json hay-plugin.defaultEnabled). */
  defaultEnabled?: boolean;
  invisible?: boolean;
  menuItems?: Array<{
    id: string;
    title: string;
    url: string;
    icon?: string;
    parent?: "settings" | "integrations" | "root";
    position?: number;
  }>;
  hooks?: string[];
  apiEndpoints?: Array<{
    path: string;
    method: "GET" | "POST" | "PUT" | "DELETE";
    handler: string;
  }>;
  trpcRouter?: string;
  /** Hosts a server-managed OAuth client secret may be sent to (exact or `*.suffix`). */
  oauthHosts?: string[];
  /**
   * The provider's app store can start the install itself. Such an install calls
   * the redirect URL with a code and no state, so the URL registered with the
   * provider must name the plugin: `<API_URL>/oauth/callback/<pluginId>`. Core
   * sends that URL as `redirect_uri` and hands a state-less callback to the
   * dashboard's connect page without exchanging its code.
   */
  oauthProviderInstall?: boolean;
  /** Outbound destinations the plugin's worker may reach (package.json hay-plugin.network). */
  network?: PluginNetwork;
  /** Secrets the worker pulls from core, each bound to a capability (package.json hay-plugin.credentials). */
  credentials?: CredentialDeclaration[];
  services?: Array<{
    name: string;
    path: string;
    singleton?: boolean;
  }>;
  dashboardPages?: Array<{
    route: string;
    component: string;
  }>;
  capabilities?: {
    system?: {
      database?: boolean;
    };
    document_importer?: {
      name: string;
      description: string;
      icon?: string;
      supportedFormats?: string[];
      configSchema?: Record<string, unknown>;
    };
    mcp?: {
      tools?: Array<{
        name: string;
        input_schema: string | object;
        label?: string;
        description?: string;
      }>;
      transport?: string;
      connection?: {
        type: "local" | "remote";
        url?: string; // Required for remote
      };
      auth?: {
        methods?: Array<"oauth2" | "jwt" | "apiKey">;
        oauth?: {
          authorizationUrl: string;
          tokenUrl: string;
          scopes?: string[]; // Required scopes
          optionalScopes?: string[]; // Optional scopes (sent as 'optional_scope' parameter)
          pkce?: boolean;
          clientIdEnvVar?: string;
          clientSecretEnvVar?: string; // Optional for CIMD
        };
      };
      installCommand?: string;
      buildCommand?: string;
      startCommand?: string;
    };
    chat_connector?: {
      type: "webhook" | "polling" | "websocket";
      publicDirectory?: string;
      realtime?: {
        type: "websocket" | "sse";
        path?: string;
      };
      features?: {
        fileUpload?: boolean;
        inlineKeyboards?: boolean;
        voiceMessages?: boolean;
        videoMessages?: boolean;
        typing?: boolean;
        readReceipts?: boolean;
      };
    };
  };
  permissions?: {
    env?: string[];
    scopes?: string[];
    database?: boolean;
    api?: string[]; // Platform API capabilities (email, scheduler, storage, etc.)
  };
  configSchema?: Record<
    string,
    {
      type: string;
      description?: string;
      label?: string;
      placeholder?: string;
      required?: boolean;
      default?: unknown;
      options?: Array<{ label: string; value: unknown }>;
      regex?: string;
      env?: string;
      encrypted?: boolean;
    }
  >;
  ui?: {
    settings?: boolean;
    configuration?: string;
    templates?: Record<string, string>;
  };
  auth?: {
    type: "oauth2" | "apiKey" | "basic" | "none";
    authorizationUrl?: string;
    tokenUrl?: string;
    scopes?: string[];
    optionalScopes?: string[];
    pkce?: boolean;
    clientIdEnvVar?: string;
    clientSecretEnvVar?: string;
  };
  settingsExtensions?: Array<{
    slot: "before-settings" | "after-settings" | "tab";
    component: string;
    tabName?: string;
    tabOrder?: number;
    props?: Record<string, unknown>;
  }>;
  i18n?: Record<string, PluginLocale>;
}

/**
 * Plugin locale data for a single language
 * Provides human-readable translations for plugin metadata and MCP tools
 */
export interface PluginLocale {
  name?: string;
  description?: string;
  /** One short sentence for the marketplace card. Falls back to `description`. */
  summary?: string;
  tools?: Record<string, { label: string; description?: string }>;
  config?: Record<string, { label: string; description?: string }>;
}

export interface WebhookRequest {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: unknown;
  query: Record<string, string>;
}

export interface WebhookResponse {
  status: number;
  headers?: Record<string, string>;
  body?: unknown;
}

// ============================================================================
// MCP (Model Context Protocol) Support
// ============================================================================

/**
 * MCP Tool Definition
 * Describes a tool/function that an MCP server provides
 */
export interface MCPToolDefinition {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

/**
 * Local MCP Server Configuration
 * MCP server that runs as a subprocess (stdio communication)
 */
export interface LocalMCPServerConfig {
  serverId: string;
  serverPath: string;
  tools?: MCPToolDefinition[]; // Optional - will be discovered from MCP server via listTools()
}

/**
 * Remote MCP Server Configuration
 * MCP server that runs externally (HTTP/SSE communication)
 */
export interface RemoteMCPServerConfig {
  serverId: string;
  url: string;
  transport: "http" | "sse" | "websocket";
  auth?: {
    type: "bearer" | "apiKey";
    token?: string;
    apiKey?: string;
  };
  tools?: MCPToolDefinition[]; // Optional - will be discovered from MCP server via listTools()
}

/**
 * MCP Servers Configuration
 * Stored in plugin_instances.config.mcpServers
 */
export interface MCPServersConfig {
  local?: LocalMCPServerConfig[];
  remote?: RemoteMCPServerConfig[];
}

/**
 * Plugin Instance Configuration (extended with MCP support)
 */
export interface PluginInstanceConfig {
  [key: string]: unknown; // Plugin-specific config fields
  mcpServers?: MCPServersConfig;
}
