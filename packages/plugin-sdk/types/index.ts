/**
 * Hay Plugin SDK - Type Definitions
 *
 * This module contains all type definitions for the Hay Plugin SDK.
 * Types are defined locally and do not import from Hay Core.
 *
 * @module @hay/plugin-sdk/types
 */

// ============================================================================
// Plugin Definition Types (Phase 2.1) ✅
// ============================================================================

export type { HayPluginDefinition, HayPluginFactory } from "./plugin";

export type {
  OnInitializeHook,
  OnStartHook,
  OnConnectedHook,
  OnConnectedResult,
  ConnectedAccount,
  OnValidateAuthHook,
  OnConfigUpdateHook,
  OnDisableHook,
  OnEnableHook,
} from "./hooks";

// ============================================================================
// Context Types (Phase 2.2) ✅
// ============================================================================

export type {
  HayGlobalContext,
  HayStartContext,
  HayConnectedContext,
  HayAuthValidationContext,
  HayConfigUpdateContext,
  HayDisableContext,
} from "./contexts";

// ============================================================================
// Logger (Phase 2.2) ✅
// ============================================================================

export type { HayLogger } from "./logger";

// ============================================================================
// Config System (Phase 2.2) ✅
// ============================================================================

export type {
  ConfigFieldType,
  ConfigFieldDescriptor,
  ConfigFieldReference,
  HayConfigDescriptorAPI,
  HayConfigRuntimeAPI,
} from "./config";

// ============================================================================
// Auth System (Phase 2.2) ✅
// ============================================================================

export type {
  ApiKeyAuthOptions,
  OAuth2AuthOptions,
  RegisterAuthAPI,
  AuthState,
  HayAuthRuntimeAPI,
} from "./auth";

// ============================================================================
// MCP System (Phase 2.2) ✅
// ============================================================================

export type {
  McpServerInstance,
  ToolCallCustomer,
  ToolCallMeta,
  McpInitializerContext,
  StdioMcpOptions,
  ExternalMcpOptions,
  LocalMcpOptions,
  ToolRiskSpec,
  ToolWriteCategory,
  ToolActivityLabels,
  ToolActivityLabelsMeta,
  HayMcpRuntimeAPI,
} from "./mcp";

// ============================================================================
// Routes (Phase 2.2) ✅
// ============================================================================

export type { HttpMethod, RouteHandler } from "./route";

// ============================================================================
// UI Pages (Phase 2.2) ✅
// ============================================================================

export type { PluginPage } from "./ui";

// ============================================================================
// Register API (Phase 2.2) ✅
// ============================================================================

export type { HayRegisterAPI, RouteOptions, UIRegistrationAPI } from "./register";

// ============================================================================
// Plugin state (persisted per org + plugin)
// ============================================================================

export type { HayPluginStateAPI, HayPluginStateSetOptions } from "./state";
export type { HayStorefrontRuntimeAPI } from "./storefront";

// ============================================================================
// Webhook Routing (shared-app fan-out)
// ============================================================================

export type {
  WebhookSignatureDescriptor,
  WebhookVerificationChallengeDescriptor,
  WebhookRouteKeyPathDescriptor,
  WebhookDeauthorizationDescriptor,
  WebhookDedupeDescriptor,
  WebhookRoutingDescriptor,
} from "./webhook-routing";

// ============================================================================
// Webchat extension point (contributions + gates)
// ============================================================================

export type {
  WebchatContributionType,
  WebchatContributionPropValue,
  WebchatContributionOptions,
  WebchatContributionDescriptor,
  WebchatGateEvent,
  WebchatGateFailurePolicy,
  WebchatGateInput,
  WebchatGateResult,
  HayWebchatGateContext,
  WebchatGateHandler,
  WebchatGateOptions,
  WebchatGateDescriptor,
  WebchatMetadata,
  RegisterWebchatAPI,
} from "./webchat";

// ============================================================================
// Setup checklist + status contract (D20)
// ============================================================================

export type {
  SetupStepKind,
  SetupStep,
  SetupState,
  SetupStatus,
  HaySetupStatusContext,
  SetupStatusHandler,
  SetupOptions,
  SetupMetadata,
} from "./setup";

// ============================================================================
// Cron Jobs (HAY-221)
// ============================================================================

export type {
  CronRetryPolicy,
  HayCronAuthAPI,
  HayCronContext,
  CronJobHandler,
  CronJobOptions,
  CronJobDescriptor,
  CronInvocationResult,
} from "./cron";

// ============================================================================
// Organization (Phase 2.2) ✅
// ============================================================================

export type { HayOrg } from "./org";

// ============================================================================
// Manifest Types (Phase 2.7) ✅
// ============================================================================

export type {
  HayPluginManifest,
  HayPluginSetupHints,
  HayPluginPackageJson,
  PluginCategory,
  PluginMarketplaceCategory,
  PluginCapability,
} from "./manifest";

// ============================================================================
// Products / Catalog Sync
// ============================================================================

export type {
  ProductStatusName,
  VariantAvailabilityName,
  CanonicalCategory,
  CanonicalOption,
  CanonicalImage,
  CanonicalSelectedOption,
  CanonicalVariant,
  CanonicalProduct,
  HayProductSourceRuntimeAPI,
} from "./products";

// ============================================================================
// Payment disputes (chargeback intake + evidence draft)
// ============================================================================

export type {
  DisputeStatusName,
  CanonicalDispute,
  HayDisputeSourceRuntimeAPI,
  DisputeEvidenceRequest,
  DisputeEvidenceErrorCode,
  DisputeEvidenceResponse,
} from "./disputes";

// ============================================================================
// Helpdesk tickets (hand-off when nobody is available)
// ============================================================================

export type {
  TicketFieldValue,
  TicketFormOption,
  TicketFormField,
  TicketFormResponse,
  TicketCreateRequest,
  TicketErrorCode,
  TicketCreateResponse,
} from "./tickets";
