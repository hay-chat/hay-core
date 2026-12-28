/**
 * Plugin SDK Type Definitions
 *
 * These types define the contract between Hay Core and the Plugin SDK.
 * The SDK uses a minimal manifest approach where metadata is fetched at runtime.
 */

import type { EventEmitter } from "events";
import type { PluginSetupHints } from "@server/types/setup.types";

// ============================================================================
// Manifest Types (Minimal - from package.json)
// ============================================================================

/**
 * Minimal manifest stored in package.json "hay-plugin" block
 * This replaces the legacy HayPluginManifest with a simpler structure.
 *
 * Config schema, auth methods, and UI pages are NOT in the manifest.
 * They are fetched from the /metadata endpoint at runtime.
 */
export interface HayPluginManifest {
  /** Entry point file (e.g., "./dist/index.js") */
  entry: string;

  /** Display name shown in UI (e.g., "Shopify") */
  displayName: string;

  /** Plugin category (e.g., "integration", "analytics") */
  category: string;

  /** Plugin capabilities array (e.g., ["routes", "mcp", "auth", "config", "ui"]) */
  capabilities: string[];

  /** Allowed environment variables (e.g., ["SHOPIFY_API_KEY"]) */
  env?: string[];

  /** When in-app setup should suggest this plugin, and what it can do for customers */
  setup?: PluginSetupHints;
}

// ============================================================================
// Plugin-Global Metadata State
// ============================================================================

/**
 * Plugin-global metadata state (not org-specific)
 * Stored in PluginRegistry.metadataState
 */
export type PluginMetadataState =
  | "missing" // Metadata not yet fetched
  | "fresh" // Metadata cached and valid
  | "stale" // Code changed (checksum mismatch), needs refetch
  | "error"; // Metadata fetch failed

/**
 * Plugin metadata response from GET /metadata endpoint
 * This is the result of onInitialize() hook execution.
 * Stored in PluginRegistry.metadata
 */
export interface PluginMetadata {
  configSchema: Record<string, ConfigFieldDescriptor>;
  authMethods: AuthMethodDescriptor[];
  routes: RouteDescriptor[];
  mcp: {
    local: LocalMcpDescriptor[];
    external: ExternalMcpDescriptor[];
  };
  /** Plugin-declared cron jobs (from register.cron). Optional for older plugins. */
  crons?: CronJobDescriptor[];
  /**
   * Plugin-declared webhook routing strategy (from register.webhookRouting).
   * Present only for plugins that fan a single shared webhook URL out to
   * per-org workers. Absent for normal per-org webhooks.
   */
  webhookRouting?: WebhookRoutingDescriptor;
  /** Plugin-declared webchat contributions and gates (from register.webchat). */
  webchat?: WebchatMetadata;
  /** Plugin-declared setup checklist (from register.setup). */
  setup?: SetupMetadata;
}

// ============================================================================
// Webchat extension point (contributions + gates)
// ============================================================================

/** Mirrors the SDK's WebchatContributionDescriptor. */
export interface WebchatContributionDescriptor {
  id: string;
  type: string;
  props: Record<string, string | number | boolean>;
  /** Prop name → config field name, resolved by Core per org. */
  configProps: Record<string, string>;
}

export type WebchatGateEvent = "conversation.create" | "message.send";

/** Mirrors the SDK's WebchatGateDescriptor. */
export interface WebchatGateDescriptor {
  event: WebchatGateEvent;
  timeoutMs: number;
  failurePolicy: "open" | "closed";
}

export interface WebchatMetadata {
  contributions: WebchatContributionDescriptor[];
  gates: WebchatGateDescriptor[];
}

// ============================================================================
// Setup checklist + status contract (register.setup, POST /setup/status)
// ============================================================================

export type SetupStepKind = "fields" | "connect" | "component" | "external" | "verify";

export interface SetupStepDescriptor {
  id: string;
  kind: SetupStepKind;
  optional?: boolean;
  fields?: string[];
  component?: string;
  url?: string;
}

export interface SetupMetadata {
  steps: SetupStepDescriptor[];
  hasStatus: boolean;
}

// ============================================================================
// Webhook Routing Descriptor (shared-app fan-out)
// ============================================================================

/**
 * Signature verification descriptor.
 *
 * Mirrors the SDK's WebhookSignatureDescriptor. Core verifies an HMAC-SHA256
 * over the exact raw request bytes using `process.env[secretEnv]` and
 * timing-safe compares against the named header.
 */
export interface WebhookSignatureDescriptor {
  header: string;
  /**
   * "sha256-hmac" = hex HMAC of the body in `header`; "sha256-hmac-base64" = the
   * same HMAC base64-encoded; "svix" = Standard Webhooks (svix-id/timestamp/signature);
   * "sha256-hmac-timestamped" = `t=<unix seconds>,<signatureKey>=<hex>` in
   * `header`, the HMAC taken over `${t}.${body}`.
   */
  format: "sha256-hmac" | "sha256-hmac-base64" | "svix" | "sha256-hmac-timestamped";
  /** For "sha256-hmac-timestamped": key of the signature pair (default "v1"). */
  signatureKey?: string;
  secretEnv: string;
}

/**
 * Verification-challenge (GET handshake) descriptor.
 *
 * Mirrors the SDK's WebhookVerificationChallengeDescriptor.
 */
export interface WebhookVerificationChallengeDescriptor {
  modeParam: string;
  verifyTokenParam: string;
  challengeParam: string;
  verifyTokenConfigField?: string;
  verifyTokenEnv?: string;
}

/**
 * Route-key extraction descriptor (minimal, no-eval dot-paths).
 *
 * Mirrors the SDK's WebhookRouteKeyPathDescriptor.
 */
export interface WebhookRouteKeyPathDescriptor {
  itemsPath: string;
  /** Dot-path on each item; "." means the item itself is the key. */
  keyPath: string;
  /** Normalisation applied to every extracted key before the owner lookup. */
  keyTransform?: "email-address";
  /** Optional sub-array inside each item, routed (and filtered) per element. */
  nested?: { itemsPath: string; keyPath: string };
}

/**
 * Deauthorization / data-deletion callback descriptor (signed request).
 *
 * Mirrors the SDK's WebhookDeauthorizationDescriptor.
 */
export interface WebhookDeauthorizationDescriptor {
  format: "signed-request";
  param: string;
  secretEnv: string;
  keyPath: string;
}

/**
 * Opt-in delivery deduplication. Mirrors the SDK's WebhookDedupeDescriptor.
 */
export type WebhookDedupeDescriptor = (
  | { source: "header"; header: string }
  | { source: "body-path"; path: string }
  | { source: "raw-body" }
) & {
  windowSeconds?: number;
};

/**
 * Full webhook routing strategy a plugin declares.
 *
 * Mirrors the SDK's WebhookRoutingDescriptor. Read from plugin metadata and
 * executed blindly by the generic webhook router; Core gains no provider
 * knowledge.
 */
export interface WebhookRoutingDescriptor {
  signature: WebhookSignatureDescriptor;
  verificationChallenge?: WebhookVerificationChallengeDescriptor;
  routeKeyPath: WebhookRouteKeyPathDescriptor;
  deauthorization?: WebhookDeauthorizationDescriptor;
  dedupe?: WebhookDedupeDescriptor;
  /**
   * When the provider is answered: at once (default), or only after every
   * routed org's worker accepted the delivery (503 + Retry-After otherwise).
   */
  ack?: "immediate" | "after-forward";
}

/**
 * Cron job descriptor (from /metadata endpoint).
 *
 * Mirrors the SDK's CronJobDescriptor — the schedule + retry policy Hay Core
 * needs to register the job per enabled org. The handler itself lives in the
 * plugin worker and is invoked via POST /cron/:name.
 */
export interface CronJobDescriptor {
  name: string;
  schedule: string;
  retryPolicy?: {
    maxRetries?: number;
    backoff?: "fixed" | "exponential";
  };
}

// ============================================================================
// Org-Scoped Runtime State
// ============================================================================

/**
 * Org-scoped runtime state (worker lifecycle per org+plugin)
 * Stored in PluginInstance.runtimeState
 */
export type PluginInstanceRuntimeState =
  | "stopped" // Worker not running
  | "starting" // Worker spawning, waiting for /metadata
  | "ready" // Worker running, healthy
  | "degraded" // Worker running but MCP/config issues
  | "error"; // Worker crashed or failed to start

/**
 * Authentication state for a plugin instance
 * Stored in PluginInstance.authState
 */
export interface AuthState {
  /** Auth method ID (e.g., "apiKey", "oauth") */
  methodId: string;

  /** Credentials (e.g., { apiKey: "..." } or { accessToken: "...", refreshToken: "..." }) */
  credentials: Record<string, unknown>;

  /** Connected external account reported by the plugin's onConnected hook (display only, not encrypted). */
  account?: ConnectedAccount;

  /**
   * Origin (`https://host`) of the accounts server that issued this OAuth
   * connection, when the provider named one on the callback (see
   * `tokenHostFromCallbackParam`). The refresh goes there. Not a secret.
   */
  oauthTokenOrigin?: string;

  /**
   * Set when core renews this connection with application-only tokens: the token
   * endpoint of the account that was authorized, the only one core will request
   * a token from. Written by core only; keep it when rewriting the auth state.
   */
  appGrant?: { tokenUrl: string };
}

/** External account an OAuth connection belongs to, as reported by the plugin. */
export interface ConnectedAccount {
  label: string;
  avatarUrl?: string;
}

// ============================================================================
// Metadata Schema Types
// ============================================================================

/**
 * Config field descriptor (from /metadata endpoint)
 */
export interface ConfigFieldDescriptor {
  type: "string" | "number" | "boolean" | "json";
  label: string;
  description?: string;
  placeholder?: string; // Placeholder text for input field in UI
  required?: boolean;
  encrypted?: boolean;
  /**
   * Resolved only inside the Hay server (e.g. OAuth client secrets used for
   * token exchange); never delivered to the plugin worker.
   */
  serverOnly?: boolean;
  default?: unknown;
  env?: string; // Environment variable fallback
  /** Technical field: shown on the Advanced tab instead of Setup (D20). */
  advanced?: boolean;
  /** Select choices (the UI renders a dropdown). */
  options?: Array<{ label: string; value: string | number }>;
  /** Show the field only when another field matches. */
  showWhen?: {
    field: string;
    equals?: string | number | boolean;
    in?: Array<string | number | boolean>;
    notEquals?: string | number | boolean;
  };
  validation?: {
    min?: number;
    max?: number;
    pattern?: string;
    enum?: unknown[];
  };
}

/**
 * Auth method descriptor (from /metadata endpoint)
 */
export interface AuthMethodDescriptor {
  /** Auth method ID (e.g., "apiKey", "oauth") */
  id: string;

  /** Auth type */
  type: "apiKey" | "oauth2";

  /** Display label */
  label: string;

  /** For API key auth: config field reference */
  configField?: string;

  /** For OAuth2 auth: authorization URL */
  authorizationUrl?: string;

  /** For OAuth2 auth: token URL */
  tokenUrl?: string;

  /** For OAuth2 auth: scopes */
  scopes?: string[];

  /** For OAuth2 auth: optional scopes */
  optionalScopes?: string[];

  /** For OAuth2 auth: client ID config field name */
  clientId?: string;

  /** For OAuth2 auth: client secret config field name */
  clientSecret?: string;

  /** For OAuth2 auth: client ID env var */
  clientIdEnv?: string;

  /** For OAuth2 auth: client secret env var */
  clientSecretEnv?: string;

  /** For OAuth2 auth: extra static query params appended to the authorize URL */
  authorizationParams?: Record<string, string>;

  /** For OAuth2 auth: "client" = code obtained by the plugin's own UI and posted to completeWithCode (redirect initiate disabled). Defaults to "redirect". */
  connectFlow?: "redirect" | "client";

  /** For OAuth2 auth: delimiter used to join scopes in the authorize URL (defaults to a space) */
  scopeSeparator?: string;

  /** For OAuth2 auth: body encoding of the code exchange and refresh POSTs ("form" default, or "json"). */
  tokenRequestFormat?: "form" | "json";

  /** For OAuth2 auth: authorize-URL query parameter carrying the client id (defaults to "client_id"). */
  clientIdParam?: string;

  /** For OAuth2 auth: the redirect URI is sent with a trailing slash. */
  redirectUriTrailingSlash?: boolean;

  /** For OAuth2 auth: code-exchange field carrying the authorization code (defaults to "code"). */
  codeParam?: string;

  /** For OAuth2 auth: where the tokens are in a wrapped token response (defaults to the top level). */
  tokenResponse?: OAuthTokenResponseEnvelope;

  /** For OAuth2 auth: endpoint of the refresh_token grant (defaults to tokenUrl). */
  refreshTokenUrl?: string;

  /** For OAuth2 auth: client credentials in the token request body (default), as HTTP Basic, or in two named headers. */
  tokenEndpointAuth?: "body" | "basic" | OAuthTokenEndpointHeaderAuth;

  /** For OAuth2 auth: extra static headers on the code exchange and refresh. */
  tokenRequestHeaders?: Record<string, string>;

  /** For OAuth2 auth: token-request headers whose value core reads from a server env var the manifest declares. */
  tokenRequestEnvHeaders?: Record<string, OAuthEnvHeader>;

  /** For OAuth2 auth: callback query parameter naming the accounts server (origin) to exchange and refresh at. */
  tokenHostFromCallbackParam?: string;

  /** For OAuth2 auth: grant_type sent with the code exchange (defaults to "authorization_code"). */
  codeGrantType?: string;

  /** For OAuth2 auth: application-only access with a signed client assertion (see the SDK type). */
  clientAssertion?: {
    privateKeyEnv: string;
    codeExchangeParams?: Record<string, string>;
    existingTokenCheck?: { url: string; header: string };
  };

  /** For OAuth2 auth: one-time token transform run after the code exchange (e.g. short→long). */
  tokenExchange?: OAuthTokenOpDescriptor;

  /** For OAuth2 auth: custom refresh strategy used instead of the standard refresh_token grant. */
  tokenRefresh?: OAuthTokenOpDescriptor;
}

/** Client credentials as two named headers. Mirrors the SDK's OAuthTokenEndpointHeaderAuth. */
export interface OAuthTokenEndpointHeaderAuth {
  type: "headers";
  idHeader: string;
  secretHeader: string;
}

/** A token-request header read from a server env var. Mirrors the SDK's OAuthEnvHeader. */
export interface OAuthEnvHeader {
  env: string;
  prefix?: string;
}

/** Wrapped token response. Mirrors the SDK's OAuthTokenResponseEnvelope. */
export interface OAuthTokenResponseEnvelope {
  /** Dot-path to the object holding access_token etc. */
  dataPath: string;
  /** Dot-path to a status code; any value other than 0 is a failure. */
  errorCodePath?: string;
}

/** Declarative token operation (exchange/refresh) executed as a single GET request. */
export interface OAuthTokenOpDescriptor {
  url: string;
  grantType: string;
  tokenParam: string;
  includeClientSecret?: boolean;
  /** Append the client id as `client_id`. */
  includeClientId?: boolean;
}

/**
 * Route descriptor (from /metadata endpoint)
 */
export interface RouteDescriptor {
  path: string;
  method: "GET" | "POST" | "PUT" | "DELETE" | "PATCH";
  description?: string;
  /** Reachable through the public plugin proxy. */
  public?: boolean;
}

/**
 * Local MCP descriptor (from /metadata endpoint)
 */
export interface LocalMcpDescriptor {
  serverId: string;
  description?: string;
  status: "available" | "unavailable";
}

/**
 * External MCP descriptor (from /metadata endpoint)
 */
export interface ExternalMcpDescriptor {
  serverId: string;
  description?: string;
  url?: string;
  status: "available" | "unavailable";
}

// ============================================================================
// Document Importer Contract
// ============================================================================

/** A logical root inside a document source (Confluence space, GitHub repo, Notion DB). */
export interface DocumentImporterRoot {
  id: string;
  label: string;
  metadata?: Record<string, unknown>;
}

/** A page descriptor returned by discover() / listChanges() — minimal metadata only. */
export interface DocumentImporterExternalPage {
  externalId: string;
  title: string;
  externalUpdatedAt: string; // ISO 8601
  externalUrl?: string;
  metadata?: Record<string, unknown>;
}

/** Full fetched page content returned by fetchPage(). */
export interface DocumentImporterFetchedPage {
  externalId: string;
  title: string;
  markdown: string;
  externalUpdatedAt: string;
  externalUrl?: string;
  attachments?: Array<{ name: string; url: string; mimeType?: string }>;
}

export type DocumentImporterChangeOp = "upsert" | "delete";

export interface DocumentImporterPageChange {
  externalId: string;
  op: DocumentImporterChangeOp;
  externalUpdatedAt?: string;
}

/**
 * Contract that a 'document_importer' plugin's tRPC sub-router must implement.
 * Core resolves the plugin's router via PluginRouterRegistry and calls these procedures
 * from the document-source sync service.
 */
export interface DocumentImporterContract {
  listRoots(input: { instanceId: string }): Promise<DocumentImporterRoot[]>;
  discover(input: { instanceId: string; rootId: string; cursor?: string }): Promise<{
    pages: DocumentImporterExternalPage[];
    nextCursor?: string;
    /**
     * Optional hint: total number of pages the importer expects to enumerate
     * for this root. Lets the sync engine report "X of Y" progress. Importers
     * that can't know this up front (e.g. cursor-only APIs) may omit it.
     */
    total?: number;
  }>;
  fetchPage(input: {
    instanceId: string;
    externalId: string;
  }): Promise<DocumentImporterFetchedPage>;
  listChanges(input: {
    instanceId: string;
    rootId: string;
    since: string;
    cursor?: string;
  }): Promise<{
    changes: DocumentImporterPageChange[];
    nextCursor?: string;
  }>;
}

// ============================================================================
// MCP Tool Types
// ============================================================================

/**
 * MCP tool definition (from GET /mcp/list-tools)
 */
export interface MCPTool {
  serverId: string;
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
  organizationId: string;
  pluginId: string;
}

// ============================================================================
// Worker Info Types
// ============================================================================

/**
 * Worker process information
 */
/**
 * The part of a child process the runner uses. A worker started in the plugin
 * host is a stand-in with the same surface.
 */
export interface WorkerProcess {
  pid?: number;
  stdout: Pick<EventEmitter, "on"> | null;
  stderr: Pick<EventEmitter, "on"> | null;
  kill(signal?: NodeJS.Signals): boolean;
  on(event: "error", listener: (error: Error) => void): unknown;
  on(
    event: "exit",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): unknown;
  once(event: "exit", listener: () => void): unknown;
}

export interface WorkerInfo {
  process: WorkerProcess;
  port: number;
  startedAt: Date;
  lastActivity: Date;
  organizationId: string;
  pluginId: string;
  instanceId: string;
  /** Release the worker's port and revoke its secret (idempotent). */
  releasePort: () => void;
  metadata?: PluginMetadata; // Plugin registry metadata
}
