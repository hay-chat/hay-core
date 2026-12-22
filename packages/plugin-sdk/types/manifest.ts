/**
 * Hay Plugin SDK - Manifest Types
 *
 * Types for the plugin manifest in package.json.
 *
 * @module @hay/plugin-sdk/types/manifest
 */

/**
 * Plugin category type.
 *
 * Determines how the plugin is classified in the Hay marketplace.
 */
export type PluginCategory = "integration" | "channel" | "tool" | "analytics" | "products";

/**
 * Marketplace section the plugin is listed under.
 *
 * - `channels`: where customers reach the merchant
 * - `commerce`: store platforms (orders, products, stock)
 * - `payments`: payment providers (payment status, refunds, disputes)
 * - `shipping`: carriers and shipping platforms (quotes, labels, tracking)
 * - `crm`: CRM, helpdesk and marketing
 * - `knowledge`: knowledge sources (docs, wikis, sheets)
 * - `booking`: calendars, scheduling and reservation systems (appointments, stays, desks)
 * - `security`: protection for the webchat
 */
export type PluginMarketplaceCategory =
  "channels" | "commerce" | "payments" | "shipping" | "crm" | "knowledge" | "booking" | "security";

/**
 * Plugin capabilities.
 *
 * Declares what features the plugin uses.
 *
 * - `products`: plugin ingests a merchant catalog (e.g. Shopify, Woo).
 *   It receives a `HayProductSourceRuntimeAPI` on `HayStartContext` to
 *   push CanonicalProduct payloads to core.
 * - `disputes`: plugin reads payment disputes (chargebacks). It receives a
 *   `HayDisputeSourceRuntimeAPI` on `HayStartContext` and answers core's
 *   `POST /disputes/evidence` (attach as a draft, never submit).
 * - `privacy`: plugin relays a provider's data-subject requests (e.g. a store's
 *   customers/redact and customers/data_request webhooks) to core's
 *   `privacy.eraseCustomer` / `privacy.exportCustomer` plugin-api calls.
 * - `credentials`: plugin pulls the secrets its manifest declares (`credentials`
 *   below) from core; required whenever any are declared.
 * - `state`: plugin keeps a small key/value store in core (`ctx.state`) that
 *   survives restarts.
 * - `storefront`: plugin reports the addresses of the store it connected
 *   (`ctx.storefront.setDomains`), so the chat widget is allowed on them.
 * - `tickets`: plugin raises helpdesk tickets when a hand-off finds nobody
 *   available. It answers core's `POST /tickets/form` and `POST /tickets/create`.
 */
export type PluginCapability =
  | "routes"
  | "mcp"
  | "auth"
  | "config"
  | "ui"
  | "messages"
  | "customers"
  | "sources"
  | "products"
  | "disputes"
  | "tickets"
  | "privacy"
  | "state"
  | "credentials"
  | "cron"
  | "email"
  | "webchat"
  | "storefront";

/**
 * Hay plugin manifest structure.
 *
 * This is the `hay-plugin` block inside package.json.
 *
 * @remarks
 * The manifest is **intentionally minimal**:
 * - NO config schema (defined in onInitialize via register.config)
 * - NO MCP definitions (registered in onStart via mcp.startLocal/External)
 * - NO auth details (registered in onInitialize via register.auth)
 *
 * The `env` field is an **allow-list** of environment variables that the
 * plugin may access. If a config field references an env var NOT in this list,
 * it's a configuration error.
 *
 * @example
 * ```json
 * {
 *   "name": "hay-plugin-shopify",
 *   "version": "0.1.0",
 *   "main": "dist/index.js",
 *   "hay-plugin": {
 *     "entry": "./dist/index.js",
 *     "displayName": "Shopify",
 *     "category": "integration",
 *     "capabilities": ["routes", "mcp", "auth", "config", "ui"],
 *     "env": ["SHOPIFY_API_KEY", "SHOPIFY_SECRET"]
 *   }
 * }
 * ```
 *
 * @see PLUGIN.md Section 2 (lines 58-92)
 */
export interface HayPluginManifest {
  /**
   * Path to the compiled plugin entry file (relative to plugin root).
   *
   * @remarks
   * This is the file that exports the result of `defineHayPlugin()`.
   * Typically `./dist/index.js` after TypeScript compilation.
   *
   * @example "./dist/index.js"
   */
  entry: string;

  /**
   * Display name shown in the Hay marketplace and dashboard.
   *
   * @example "Shopify"
   */
  displayName: string;

  /**
   * Plugin category for marketplace classification.
   *
   * @example "integration"
   */
  category: PluginCategory;

  /**
   * Section of the Hay marketplace the plugin is listed under. Plugins without
   * one appear under "Other".
   *
   * @example "commerce"
   */
  marketplaceCategory?: PluginMarketplaceCategory;

  /**
   * List of capabilities the plugin uses.
   *
   * @remarks
   * This helps Hay understand what features the plugin needs:
   * - `routes`: Plugin registers HTTP routes
   * - `mcp`: Plugin starts MCP servers
   * - `auth`: Plugin uses authentication
   * - `config`: Plugin has configuration settings
   * - `ui`: Plugin provides UI extensions
   *
   * @example ["routes", "mcp", "auth", "config"]
   */
  capabilities: PluginCapability[];

  /**
   * Allow-list of environment variables the plugin may access.
   *
   * @remarks
   * - Only env vars listed here can be used as fallbacks in config fields.
   * - If a config field has `env: "SHOPIFY_API_KEY"` but "SHOPIFY_API_KEY"
   *   is NOT in this list, it's a configuration error.
   * - This prevents plugins from accessing core env vars (DB_PASSWORD, etc.).
   *
   * @example ["SHOPIFY_API_KEY", "SHOPIFY_SECRET"]
   */
  env?: string[];

  /**
   * Secrets core delivers to the worker on request, not at spawn.
   *
   * @remarks
   * Declare every secret config field (`encrypted: true`) the plugin reads, and
   * `"auth"` when it has a connected account (OAuth tokens, API keys kept in the
   * auth state). Each is bound to a capability the plugin also declares; core hands
   * it out only to a worker holding that capability, never a refresh token. `hosts`
   * names where the credential is sent. Read them as usual with `ctx.config` and
   * `ctx.auth`.
   *
   * @example
   * [{ "name": "apiKey", "source": "config", "capability": "mcp", "hosts": ["api.example.com"] }]
   */
  credentials?: Array<{
    name: string;
    source: "config" | "auth";
    capability: PluginCapability;
    hosts?: Array<string | { fromConfig: string; suffix?: string }>;
  }>;

  /**
   * Outbound network destinations the worker may reach. Everything else is
   * refused by the egress proxy.
   *
   * @example
   * { "egress": ["api.example.com", "*.cdn.example.com:8443", { "fromConfig": "baseUrl" }] }
   */
  network?: {
    egress?: Array<string | { fromConfig: string; suffix?: string }>;
  };

  /**
   * When in-app setup should suggest this plugin, and what it can do for customers.
   *
   * @remarks
   * Declare `handles` only for things the plugin's tools really do. A plugin
   * whose refund tool only records a request and hands off does not handle
   * `refunds`. Unknown values are dropped by core.
   */
  setup?: HayPluginSetupHints;
}

/** Optional `setup` block of the `hay-plugin` manifest. */
export interface HayPluginSetupHints {
  /** Business types that should be offered this plugin. */
  businessTypes: Array<"store" | "saas" | "service" | "other">;
  /** Where the plugin appears in the "what do you already use" step. */
  group:
    | "commerce"
    | "shipping"
    | "payments"
    | "crm"
    | "helpdesk"
    | "marketing"
    | "knowledge"
    | "booking";
  /** Customer requests the plugin's tools can fulfil. */
  handles?: Array<
    "orders" | "refunds" | "order_changes" | "billing" | "subscriptions" | "bookings"
  >;
}

/**
 * Package.json with Hay plugin manifest.
 *
 * @remarks
 * This is the full package.json structure with the `hay-plugin` field.
 */
export interface HayPluginPackageJson {
  /**
   * Package name (e.g., "hay-plugin-shopify")
   */
  name: string;

  /**
   * Package version (semver)
   */
  version: string;

  /**
   * Main entry point (optional, typically same as hay-plugin.entry)
   */
  main?: string;

  /**
   * Hay plugin manifest
   */
  "hay-plugin": HayPluginManifest;

  /**
   * Other standard package.json fields
   */
  [key: string]: any;
}
