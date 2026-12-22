/**
 * Hay Plugin SDK - Main SDK Export
 *
 * This is the main entry point for the Hay Plugin SDK.
 * Plugin authors import from this module to build plugins.
 *
 * Example usage:
 * ```typescript
 * import { defineHayPlugin } from '@hay/plugin-sdk';
 *
 * export default defineHayPlugin((ctx) => ({
 *   name: 'My Plugin',
 *   onInitialize() {
 *     // Register config, auth, routes, UI
 *   },
 *   async onStart(ctx) {
 *     // Start MCP servers, connect to services
 *   }
 * }));
 * ```
 *
 * @module @hay/plugin-sdk
 */

// ============================================================================
// Core Factory (Phase 3.1) ✅
// ============================================================================

export { defineHayPlugin, PluginDefinitionError } from "./factory.js";

// ============================================================================
// Logger (Phase 3.2) ✅
// ============================================================================

export { Logger, createLogger, type LoggerContext } from "./logger.js";

// ============================================================================
// Stdio MCP Client
// ============================================================================

export { StdioMcpClient, type StdioMcpClientOptions, type McpTool } from "./stdio-mcp-client.js";

export { DISPUTE_EVIDENCE_ROUTE, DISPUTE_EVIDENCE_FILE_PREFIX } from "./dispute-source-runtime.js";

/** Core-only worker routes of the `tickets` capability (see types/tickets.ts). */
export const TICKET_FORM_ROUTE = "/tickets/form";
export const TICKET_CREATE_ROUTE = "/tickets/create";

// ============================================================================
// Re-export types for convenience
// ============================================================================

export type {
  // Plugin core
  HayPluginDefinition,
  HayPluginFactory,

  // Hooks
  OnInitializeHook,
  OnStartHook,
  OnValidateAuthHook,
  OnConfigUpdateHook,
  OnDisableHook,
  OnEnableHook,

  // Contexts
  HayGlobalContext,
  HayStartContext,
  HayAuthValidationContext,
  HayConfigUpdateContext,
  HayDisableContext,

  // Config
  ConfigFieldType,
  ConfigFieldDescriptor,
  ConfigFieldReference,
  HayConfigDescriptorAPI,
  HayConfigRuntimeAPI,

  // Auth
  ApiKeyAuthOptions,
  OAuth2AuthOptions,
  RegisterAuthAPI,
  AuthState,
  HayAuthRuntimeAPI,

  // MCP
  McpServerInstance,
  ToolCallCustomer,
  ToolCallMeta,
  McpInitializerContext,
  ExternalMcpOptions,
  LocalMcpOptions,
  ToolRiskSpec,
  ToolWriteCategory,
  HayMcpRuntimeAPI,

  // Cron
  CronRetryPolicy,
  HayCronAuthAPI,
  HayCronContext,
  CronJobHandler,
  CronJobOptions,
  CronJobDescriptor,

  // Webchat
  WebchatContributionType,
  WebchatContributionOptions,
  WebchatGateEvent,
  WebchatGateInput,
  WebchatGateResult,
  HayWebchatGateContext,
  WebchatGateHandler,
  WebchatGateOptions,

  // Other
  HayLogger,
  HayOrg,
  HayRegisterAPI,
  PluginPage,
  HttpMethod,
  RouteHandler,

  // Products
  ProductStatusName,
  VariantAvailabilityName,
  CanonicalCategory,
  CanonicalOption,
  CanonicalImage,
  CanonicalSelectedOption,
  CanonicalVariant,
  CanonicalProduct,
  HayProductSourceRuntimeAPI,

  // Payment disputes
  DisputeStatusName,
  CanonicalDispute,
  HayDisputeSourceRuntimeAPI,
  HayStorefrontRuntimeAPI,
  DisputeEvidenceRequest,
  DisputeEvidenceErrorCode,
  DisputeEvidenceResponse,

  // Helpdesk tickets
  TicketFieldValue,
  TicketFormOption,
  TicketFormField,
  TicketFormResponse,
  TicketCreateRequest,
  TicketErrorCode,
  TicketCreateResponse,
} from "../types/index.js";

// ============================================================================
// Future SDK exports (upcoming phases):
// ============================================================================
// - Phase 3.3: Register API implementation
// - Phase 3.4: Config descriptor API implementation
// - Phase 3.5: Runtime config API implementation
// - Phase 3.6: Runtime auth API implementation
// - Phase 3.7: MCP runtime API implementation
