import { pluginInstanceRepository } from "../repositories/plugin-instance.repository";
import { pluginRegistryRepository } from "../repositories/plugin-registry.repository";
import { pluginWebhookRouteRepository } from "../repositories/plugin-webhook-route.repository";
import { pluginManagerService } from "./plugin-manager.service";
import crypto from "crypto";
import type { Request, Response } from "express";
import { oauthStateService, STATE_TTL_SECONDS } from "./oauth-state.service";
import { watchStoreConnection } from "./store-connection-events";
import { resolveConfigWithEnv, resolveConfigForWorker } from "../lib/config-resolver";
import { configEnvAllowList } from "../lib/plugin-env";
import {
  assertOAuthEndpoint,
  oauthEndpointPolicy,
  type OAuthEndpointPolicy,
} from "../lib/oauth-endpoint";
import { config, getApiUrl } from "../config/env";
import type {
  OAuthTokenData,
  OAuthManifestConfig,
  OAuthConnectionStatus,
  OAuthTokenRequestOptions,
  OAuthTokenResponseFields,
} from "../types/oauth.types";
import type { PluginEnvSource } from "../lib/plugin-env";
import type { HayPluginManifest } from "../types/plugin.types";
import type {
  AuthMethodDescriptor,
  AuthState,
  ConfigFieldDescriptor,
  OAuthTokenResponseEnvelope,
} from "../types/plugin-sdk.types";
import { getPath } from "../lib/dot-path";
import { parseConnectedAccount, parseConnectedCredentials } from "../lib/connected-account";
import {
  assertTokenAccepted,
  readSigningKey,
  requestApplicationToken,
  type SigningKey,
} from "../lib/client-assertion";
import { createLogger } from "@server/lib/logger";
import { safeFetch } from "@server/utils/ssrf";
import { TRPCError } from "@trpc/server";
import { workerFetch } from "@server/lib/worker-client";
import { runExclusive } from "@server/lib/keyed-mutex";

const logger = createLogger("oauth");

const sha256Hex = (value: string): string =>
  crypto.createHash("sha256").update(value).digest("hex");

/** One cookie per connect in progress, so two started side by side do not replace each other. */
const bindingCookieName = (state: string): string =>
  `hay_oauth_binding_${sha256Hex(state).slice(0, 16)}`;

/** The redirect URL every provider is given, before a plugin id or trailing slash is added. */
const redirectUriBase = (): string =>
  process.env.OAUTH_REDIRECT_URI || `${getApiUrl()}/oauth/callback`;

/**
 * Lax: the cookie must come back on the provider's redirect, which is a cross-site top-level
 * GET. "none" only where the dashboard is on another site than the API (the session cookie is
 * configured the same way there), since such a response cannot set a Lax cookie.
 */
function bindingCookieOptions() {
  return {
    httpOnly: true,
    // Read when a cookie is set, the same values the session cookie uses.
    secure: config.domain.useSSL,
    sameSite: config.authCookie.sameSite === "none" ? ("none" as const) : ("lax" as const),
    // Without a trailing slash, so the cookie also reaches `/oauth/callback/<pluginId>`.
    path: new URL(redirectUriBase()).pathname.replace(/\/+$/, "") || "/",
  };
}

/** Budget for calls to a provider's token endpoint. */
const TOKEN_REQUEST_TIMEOUT_MS = 15_000;
/** Budget for the worker's on-connected hook. */
const WORKER_HOOK_TIMEOUT_MS = 30_000;
/** How long a connect waits for a worker that is still starting before it gives up on the hook. */
const WORKER_STARTING_RETRIES = 20;
const WORKER_STARTING_RETRY_MS = process.env.NODE_ENV === "test" ? 0 : 500;

/** Fields core sets on a code exchange; a plugin's extra params cannot replace them. */
const RESERVED_TOKEN_FIELDS = new Set([
  "grant_type",
  "code",
  "redirect_uri",
  "client_id",
  "client_secret",
  "code_verifier",
  "refresh_token",
]);

/**
 * Coerce a resolved config/credential value (typed `unknown`) to a string,
 * or null if it is absent or not a string. OAuth client credentials are
 * always stored as strings, but the config resolver and authState typings
 * surface them as `unknown`.
 */
function asCredentialString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/**
 * Substitute the per-flow placeholders in an OAuth URL.
 *
 * SDK oauth2 methods declare their URLs as static strings, so two values are
 * resolved at flow time:
 * - `{shop}`: some providers (e.g. Shopify) host the endpoints on a
 *   per-merchant domain (`https://{shop}/admin/oauth/...`); filled from the
 *   instance's `shopDomain` config.
 * - `{client_id}`: some providers put the app id in the authorize path
 *   (`https://…/apps/{client_id}/authorize`); filled from the resolved client id.
 *
 * Generic + safe: URLs without placeholders are returned untouched.
 */
export function substituteUrlPlaceholders(
  url: string,
  values: { shopDomain: unknown; clientId: string },
): string {
  if (!url) return url;
  const withClientId = url.replace(/\{client_id\}/g, encodeURIComponent(values.clientId));
  return substituteShopPlaceholder(withClientId, values.shopDomain);
}

function substituteShopPlaceholder(url: string, shopDomain: unknown): string {
  if (!url.includes("{shop}")) return url;
  const shop = String(shopDomain ?? "")
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/+$/, "");
  if (!shop) {
    // BAD_REQUEST: missing user config, not a server defect (keeps it out of error tracking).
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "This connection requires a store domain to be saved before connecting.",
    });
  }
  return url.replace(/\{shop\}/g, shop);
}

/** Token-response fields core already maps onto its own credential keys. */
const STANDARD_TOKEN_FIELDS = new Set([
  "access_token",
  "refresh_token",
  "expires_in",
  "expires_at",
  "token_type",
  "scope",
]);
const TOKEN_EXTRA_KEY_PATTERN = /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/;
const MAX_TOKEN_EXTRA_KEYS = 20;
const MAX_TOKEN_EXTRA_LENGTH = 4096;

/**
 * Keep the non-standard scalar fields of a token response (e.g. a provider's
 * store or account id) so the plugin can read them from its credentials.
 * Strings, finite numbers and booleans are stringified; objects, arrays,
 * malformed keys and oversized values are dropped; at most 20 keys are kept.
 */
export function tokenResponseExtras(data: unknown): Record<string, string> | undefined {
  if (!data || typeof data !== "object" || Array.isArray(data)) return undefined;
  const extras: Record<string, string> = {};
  let count = 0;
  for (const [key, value] of Object.entries(data as Record<string, unknown>)) {
    if (count >= MAX_TOKEN_EXTRA_KEYS) break;
    if (STANDARD_TOKEN_FIELDS.has(key) || !TOKEN_EXTRA_KEY_PATTERN.test(key)) continue;
    let text: string;
    if (typeof value === "string") text = value;
    else if (typeof value === "number" && Number.isFinite(value)) text = String(value);
    else if (typeof value === "boolean") text = String(value);
    else continue;
    if (text.length === 0 || text.length > MAX_TOKEN_EXTRA_LENGTH) continue;
    extras[key] = text;
    count++;
  }
  return count > 0 ? extras : undefined;
}

/**
 * Read the standard token fields out of a token endpoint's JSON response.
 *
 * Without an envelope the response itself holds them (OAuth 2.0). With one
 * (providers that answer `{ code, message, data: { access_token, … } }`), a
 * non-zero value at `errorCodePath` is a failure even on HTTP 200, and the
 * fields are read from the object at `dataPath`, which must carry an access
 * token. Error text never includes the response body: it may hold tokens.
 */
export function readTokenResponse(
  body: unknown,
  envelope?: OAuthTokenResponseEnvelope,
): OAuthTokenResponseFields {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new Error("Token endpoint did not return a JSON object");
  }
  if (!envelope) {
    return body as OAuthTokenResponseFields;
  }

  if (envelope.errorCodePath) {
    const errorCode = getPath(body, envelope.errorCodePath);
    if (errorCode !== undefined && errorCode !== 0 && errorCode !== "0") {
      const shown =
        typeof errorCode === "string" || typeof errorCode === "number"
          ? String(errorCode).slice(0, 64)
          : "unknown";
      throw new Error(`Token endpoint returned error code ${shown}`);
    }
  }

  const data = getPath(body, envelope.dataPath);
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error("Token endpoint response carried no token data");
  }
  const fields = data as OAuthTokenResponseFields;
  if (typeof fields.access_token !== "string" || fields.access_token.length === 0) {
    throw new Error("Token endpoint response carried no access token");
  }
  return fields;
}

/**
 * Lifetime of an access token from a token response's `expires_in`: the number
 * itself, or a string of digits (some providers send `"3600"`). Anything else
 * means the response gave no lifetime.
 */
export function tokenLifetimeSeconds(value: unknown): number | undefined {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : undefined;
  }
  if (typeof value === "string" && /^\d{1,12}$/.test(value.trim())) {
    return Number(value.trim());
  }
  return undefined;
}

/** Token-request headers core sets itself; a plugin's extra headers cannot replace them. */
const RESERVED_TOKEN_REQUEST_HEADERS = new Set([
  "authorization",
  "content-type",
  "content-length",
  "accept",
  "host",
  "cookie",
]);
/** A header name a plugin may declare for the client credentials or an env-sourced value. */
const TOKEN_HEADER_NAME_PATTERN = /^[a-zA-Z0-9_-]+$/;
const MAX_ENV_HEADER_PREFIX_LENGTH = 32;
const MAX_TOKEN_ORIGIN_LENGTH = 255;

/**
 * Replace the origin of a token endpoint with the accounts server the provider
 * named on the callback, keeping the declared path and query.
 */
export function withTokenOrigin(endpointUrl: string, origin: string): string {
  const url = new URL(endpointUrl);
  return `${origin}${url.pathname}${url.search}`;
}

/**
 * Read an accounts-server origin (from the OAuth callback, or stored with the
 * connection). It is caller-controlled, so it only counts as a bare
 * `https://host` whose host the plugin's static manifest lists in `oauthHosts`,
 * whoever owns the client secret.
 */
export function parseTokenOrigin(value: unknown, declaredHosts: OAuthEndpointPolicy): string {
  const invalid = new TRPCError({
    code: "BAD_REQUEST",
    message: "The provider named an accounts server this connection cannot use",
  });
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_TOKEN_ORIGIN_LENGTH) {
    throw invalid;
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw invalid;
  }
  if (url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw invalid;
  }
  assertOAuthEndpoint(url.origin, declaredHosts);
  return url.origin;
}

/**
 * Headers and body of a token-endpoint POST (code exchange or refresh).
 *
 * `grantFields` are the grant's own fields. The client credentials follow them
 * in the body (OAuth 2.0 default), or go in an HTTP Basic header
 * (`tokenEndpointAuth: "basic"`) or in two named headers (`{ type: "headers" }`).
 * `trailingFields` come last. `envHeaders` are the already-resolved
 * `tokenRequestEnvHeaders` (see `resolveTokenRequestEnvHeaders`).
 */
export function buildTokenRequest(
  grantFields: Record<string, string>,
  credentials: { clientId: string; clientSecret: string | null },
  options: OAuthTokenRequestOptions,
  extra: {
    accept?: boolean;
    trailingFields?: Record<string, string>;
    envHeaders?: Record<string, string>;
  } = {},
): { headers: Record<string, string>; body: string } {
  const json = options.tokenRequestFormat === "json";
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(options.tokenRequestHeaders ?? {})) {
    // The declaration comes from the plugin worker: keep only well-formed
    // name/value pairs, and never a header core sets.
    if (
      typeof value === "string" &&
      /^[a-zA-Z0-9-]+$/.test(name) &&
      !/[\r\n]/.test(value) &&
      !RESERVED_TOKEN_REQUEST_HEADERS.has(name.toLowerCase())
    ) {
      headers[name] = value;
    }
  }
  Object.assign(headers, extra.envHeaders);
  headers["Content-Type"] = json ? "application/json" : "application/x-www-form-urlencoded";
  if (extra.accept) {
    headers.Accept = "application/json";
  }

  const fields: Record<string, string> = { ...grantFields };
  const endpointAuth = options.tokenEndpointAuth;
  if (endpointAuth === "basic") {
    if (!credentials.clientSecret) {
      throw new Error("OAuth client secret not configured");
    }
    const basic = Buffer.from(`${credentials.clientId}:${credentials.clientSecret}`).toString(
      "base64",
    );
    headers.Authorization = `Basic ${basic}`;
  } else if (typeof endpointAuth === "object" && endpointAuth !== null) {
    // The declaration comes from the plugin worker: check it again here.
    const { idHeader, secretHeader } = endpointAuth;
    const usable = (name: unknown): name is string =>
      typeof name === "string" &&
      TOKEN_HEADER_NAME_PATTERN.test(name) &&
      !RESERVED_TOKEN_REQUEST_HEADERS.has(name.toLowerCase());
    if (
      endpointAuth.type !== "headers" ||
      !usable(idHeader) ||
      !usable(secretHeader) ||
      idHeader.toLowerCase() === secretHeader.toLowerCase()
    ) {
      throw new Error("OAuth token endpoint auth is not declared correctly");
    }
    if (!credentials.clientSecret) {
      throw new Error("OAuth client secret not configured");
    }
    if (/[\r\n]/.test(credentials.clientId) || /[\r\n]/.test(credentials.clientSecret)) {
      throw new Error("OAuth client credentials cannot be sent as headers");
    }
    headers[idHeader] = credentials.clientId;
    headers[secretHeader] = credentials.clientSecret;
  } else {
    fields.client_id = credentials.clientId;
    // Only add client_secret for traditional OAuth (not CIMD)
    if (credentials.clientSecret) {
      fields.client_secret = credentials.clientSecret;
    }
  }
  Object.assign(fields, extra.trailingFields);

  return { headers, body: json ? JSON.stringify(fields) : new URLSearchParams(fields).toString() };
}

export class OAuthService {
  /**
   * The redirect URI sent to the provider. Plugins whose provider can start
   * the install itself (manifest `oauthProviderInstall`) register a URL that
   * names the plugin, and providers that check `redirect_uri` want exactly
   * that one. A method that declares `redirectUriTrailingSlash` gets the same
   * URL ending in "/" (the callback route answers both).
   */
  getRedirectUri(
    plugin: { pluginId: string; manifest?: unknown },
    oauth2Method?: Pick<AuthMethodDescriptor, "redirectUriTrailingSlash">,
  ): string {
    const base = redirectUriBase();
    const uri = (plugin.manifest as HayPluginManifest | undefined)?.oauthProviderInstall
      ? `${base}/${encodeURIComponent(plugin.pluginId)}`
      : base;
    return oauth2Method?.redirectUriTrailingSlash && !uri.endsWith("/") ? `${uri}/` : uri;
  }

  /**
   * True for a connection made before application access existed for it: a
   * stored token with no expiry that core has not moved over yet. Cheap, so
   * callers can decide whether to call {@link refreshToken}, which does the move
   * (or finds that it does not apply, e.g. the organization's own app).
   */
  awaitsApplicationToken(
    plugin: { metadata?: { authMethods?: AuthMethodDescriptor[] } | null } | null | undefined,
    instance: { authMethod?: string | null; authState?: AuthState | null },
  ): boolean {
    const assertion = plugin?.metadata?.authMethods?.find(
      (m) => m.type === "oauth2",
    )?.clientAssertion;
    const credentials = instance.authState?.credentials;
    return (
      !!assertion?.existingTokenCheck &&
      !!process.env[assertion.privateKeyEnv] &&
      instance.authMethod === "oauth" &&
      !instance.authState?.appGrant &&
      !!credentials?.accessToken &&
      !credentials.expiresAt &&
      !credentials.refreshToken
    );
  }

  /**
   * Whether this connection uses application-only access, and with which key.
   * Requires a core-shipped plugin that declares it and the platform's own app
   * (client id from server env): a key proves nothing for an app the
   * organization brought itself. `signingKey` is null when the key is unset.
   */
  private applicationAccess(
    plugin: PluginEnvSource & { pluginId?: string },
    oauth2Method: AuthMethodDescriptor,
    clientIdSource: string | undefined,
  ): {
    assertion: NonNullable<AuthMethodDescriptor["clientAssertion"]>;
    signingKey: SigningKey | null;
  } | null {
    const assertion = oauth2Method.clientAssertion;
    if (!assertion || plugin.sourceType !== "core" || clientIdSource !== "env") return null;
    if (!configEnvAllowList(plugin).has(assertion.privateKeyEnv)) {
      logger.warn(
        { pluginId: plugin.pluginId, env: assertion.privateKeyEnv },
        "Client assertion key env var is not declared in the plugin manifest",
      );
      return null;
    }
    return { assertion, signingKey: readSigningKey(assertion.privateKeyEnv) };
  }

  /**
   * Check if OAuth is available for a plugin
   * OAuth is available if:
   * 1. Plugin manifest has auth.type === "oauth2"
   * 2. Client ID environment variable is set
   */
  isOAuthAvailable(pluginId: string, manifest: HayPluginManifest): boolean {
    // Check if plugin supports OAuth via auth.type field (TypeScript-first plugins)
    if (manifest.auth?.type === "oauth2") {
      const credentials = this.getClientCredentials(pluginId, manifest);
      return credentials.clientId !== null;
    }

    return false;
  }

  /**
   * Get OAuth client credentials from environment
   * For CIMD: Only client_id is needed (set to redirect URI)
   * For traditional OAuth: Both client_id and client_secret are needed
   */
  getClientCredentials(
    pluginId: string,
    manifest: HayPluginManifest,
  ): {
    clientId: string | null;
    clientSecret: string | null;
  } {
    // For TypeScript-first plugins: Look for CLIENT_ID and CLIENT_SECRET in permissions.env or auth config
    if (manifest.auth?.type === "oauth2") {
      // First check auth config for env var names
      if (manifest.auth.clientIdEnvVar && manifest.auth.clientSecretEnvVar) {
        return {
          clientId: process.env[manifest.auth.clientIdEnvVar] || null,
          clientSecret: process.env[manifest.auth.clientSecretEnvVar] || null,
        };
      }

      // Fallback: check permissions.env
      if (manifest.permissions?.env) {
        const envVars = manifest.permissions.env;
        const clientIdVar = envVars.find((v: string) => v.includes("CLIENT_ID"));
        const clientSecretVar = envVars.find((v: string) => v.includes("CLIENT_SECRET"));

        return {
          clientId: clientIdVar ? process.env[clientIdVar] || null : null,
          clientSecret: clientSecretVar ? process.env[clientSecretVar] || null : null,
        };
      }
    }

    // Legacy: Check old object-based capabilities format
    const oauthConfig = manifest.capabilities?.mcp?.auth?.oauth;
    if (!oauthConfig) {
      return { clientId: null, clientSecret: null };
    }

    const clientIdVar =
      oauthConfig.clientIdEnvVar || `${pluginId.toUpperCase().replace(/-/g, "_")}_OAUTH_CLIENT_ID`;
    const clientSecretVar =
      oauthConfig.clientSecretEnvVar ||
      `${pluginId.toUpperCase().replace(/-/g, "_")}_OAUTH_CLIENT_SECRET`;

    return {
      clientId: process.env[clientIdVar] || null,
      clientSecret: process.env[clientSecretVar] || null,
    };
  }

  /**
   * Load everything an OAuth flow needs for one org + plugin: the registry
   * entry, the org's instance, the plugin's oauth2 auth method and the client
   * credentials resolved from instance config (with .env fallback) or the
   * stored authState. Shared by initiate, callback, code-exchange and refresh.
   *
   * Throws TRPCError so tRPC callers surface a meaningful code; the callback
   * path catches it and reports `error.message` as before.
   */
  private async resolveOAuthContext(
    organizationId: string,
    pluginId: string,
  ): Promise<{
    plugin: NonNullable<Awaited<ReturnType<typeof pluginRegistryRepository.findByPluginId>>>;
    instance: NonNullable<Awaited<ReturnType<typeof pluginInstanceRepository.findByOrgAndPlugin>>>;
    oauth2Method: AuthMethodDescriptor;
    clientId: string;
    clientSecret: string | null;
    resolved: ReturnType<typeof resolveConfigWithEnv>;
    endpointPolicy: OAuthEndpointPolicy;
    /** Only the hosts the static manifest lists, whoever owns the client secret. */
    declaredHostsPolicy: OAuthEndpointPolicy;
    clientIdSource: string | undefined;
  }> {
    const plugin = await pluginRegistryRepository.findByPluginId(pluginId);
    if (!plugin) {
      throw new TRPCError({ code: "NOT_FOUND", message: `Plugin ${pluginId} not found` });
    }

    const instance = await pluginInstanceRepository.findByOrgAndPlugin(organizationId, pluginId);
    if (!instance) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: `Plugin ${pluginId} not configured for this organization`,
      });
    }

    if (!plugin.metadata?.authMethods) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: `Plugin ${pluginId} does not have metadata`,
      });
    }

    const oauth2Method = plugin.metadata.authMethods.find(
      (method: AuthMethodDescriptor) => method.type === "oauth2",
    );
    if (!oauth2Method) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: `Plugin ${pluginId} does not support OAuth`,
      });
    }
    logger.debug({ methodId: oauth2Method.id }, "OAuth2 method found in metadata");

    const clientIdFieldName = oauth2Method.clientId;
    const clientSecretFieldName = oauth2Method.clientSecret;
    if (!clientIdFieldName || !clientSecretFieldName) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: `OAuth2 method missing clientId or clientSecret field references`,
      });
    }

    // Config resolver gives decrypted values with .env fallback; authState
    // credentials are the legacy fallback for instances configured before
    // config-backed OAuth fields existed.
    const configSchema = plugin.metadata?.configSchema || {};
    const resolved = resolveConfigWithEnv(
      instance.config,
      configSchema as Record<string, ConfigFieldDescriptor>,
      {
        decrypt: true,
        maskSecrets: false, // We need actual values for OAuth flow
        allowedEnv: configEnvAllowList(plugin),
      },
    );

    const clientId =
      asCredentialString(resolved.metadata[clientIdFieldName]?.value) ||
      asCredentialString(instance.authState?.credentials?.[clientIdFieldName]);
    const clientSecret =
      asCredentialString(resolved.metadata[clientSecretFieldName]?.value) ||
      asCredentialString(instance.authState?.credentials?.[clientSecretFieldName]);

    logger.debug(
      { clientIdSet: !!clientId, clientSecretSet: !!clientSecret },
      "OAuth client credentials resolved",
    );

    // Note: client_secret is optional (for CIMD, client_id is the redirect URI itself)
    if (!clientId) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: `OAuth client ID not configured for plugin ${pluginId}`,
      });
    }

    const declaredHosts = (plugin.manifest as HayPluginManifest | undefined)?.oauthHosts;
    const endpointPolicy = oauthEndpointPolicy({
      managedSecret: resolved.metadata[clientSecretFieldName]?.source === "env",
      declaredHosts,
    });
    const declaredHostsPolicy: OAuthEndpointPolicy = { allowedHosts: declaredHosts ?? [] };

    const clientIdSource = resolved.metadata[clientIdFieldName]?.source;

    return {
      plugin,
      instance,
      oauth2Method,
      clientId,
      clientSecret,
      resolved,
      endpointPolicy,
      declaredHostsPolicy,
      clientIdSource,
    };
  }

  /**
   * The URL and server-held headers of a token-endpoint call (code exchange or
   * refresh_token grant): placeholders filled, the origin replaced by the
   * accounts server of this connection when there is one, and every check on
   * where core may send the code, the tokens and its secrets applied.
   */
  private prepareTokenEndpoint(
    declaredUrl: string,
    context: Pick<
      Awaited<ReturnType<OAuthService["resolveOAuthContext"]>>,
      "plugin" | "oauth2Method" | "clientId" | "resolved" | "endpointPolicy" | "declaredHostsPolicy"
    >,
    tokenOrigin: string | undefined,
  ): { url: string; envHeaders: Record<string, string> | undefined } {
    let url = substituteUrlPlaceholders(declaredUrl, {
      shopDomain: context.resolved.values.shopDomain,
      clientId: context.clientId,
    });
    if (tokenOrigin) {
      url = withTokenOrigin(url, tokenOrigin);
    }
    assertOAuthEndpoint(url, context.endpointPolicy);

    const envHeaders = this.resolveTokenRequestEnvHeaders(context.plugin, context.oauth2Method);
    if (envHeaders) {
      // A server-held secret goes along: only to a host the manifest declares.
      assertOAuthEndpoint(url, context.declaredHostsPolicy);
    }
    return { url, envHeaders };
  }

  /**
   * Values of the token-request headers a plugin sources from server env vars
   * (`tokenRequestEnvHeaders`). The declaration comes from the running worker,
   * so a variable only resolves when the plugin's static manifest may read it
   * (see `configEnvAllowList`). A header that cannot be resolved fails the
   * request: the provider would reject it anyway, less clearly.
   */
  private resolveTokenRequestEnvHeaders(
    plugin: Parameters<typeof configEnvAllowList>[0],
    oauth2Method: AuthMethodDescriptor,
  ): Record<string, string> | undefined {
    const declared = oauth2Method.tokenRequestEnvHeaders;
    if (!declared || typeof declared !== "object") return undefined;
    const entries = Object.entries(declared);
    if (entries.length === 0) return undefined;

    const allowedEnv = configEnvAllowList(plugin);
    const headers: Record<string, string> = {};
    for (const [name, source] of entries) {
      const lower = name.toLowerCase();
      const reserved =
        lower === "authorization"
          ? oauth2Method.tokenEndpointAuth === "basic"
          : RESERVED_TOKEN_REQUEST_HEADERS.has(lower);
      const prefix = source?.prefix ?? "";
      if (
        !TOKEN_HEADER_NAME_PATTERN.test(name) ||
        reserved ||
        typeof source?.env !== "string" ||
        typeof prefix !== "string" ||
        prefix.length > MAX_ENV_HEADER_PREFIX_LENGTH ||
        /[\r\n]/.test(prefix)
      ) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `OAuth token request header "${name.slice(0, 64)}" is not declared correctly`,
        });
      }
      if (!allowedEnv.has(source.env)) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: `OAuth token request header "${name}" reads a server variable the plugin's manifest does not declare`,
        });
      }
      const value = process.env[source.env];
      if (!value || /[\r\n]/.test(value)) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: `OAuth token request header "${name}" is not configured on the server (${source.env})`,
        });
      }
      headers[name] = `${prefix}${value}`;
    }
    return headers;
  }

  /**
   * Complete an OAuth connection from a code the client obtained out-of-band
   * (Meta Embedded Signup: the FB JS SDK pops up the signup dialog and hands a
   * short-lived code to the dashboard, which posts it here).
   *
   * The exchange is `GET {tokenUrl}?client_id&client_secret&code` — no
   * redirect_uri, no grant_type — per Meta's business-token exchange. The code
   * has a 30 s TTL, so the exchange runs synchronously in this request.
   *
   * `extras` are client-supplied, untrusted values (e.g. `waba_id`,
   * `phone_number_id` from the signup dialog). They are forwarded verbatim to
   * the plugin's `onConnected` hook, which must verify them against the
   * provider with the stored token before trusting them.
   */
  async completeWithCode(
    organizationId: string,
    pluginId: string,
    code: string,
    extras?: Record<string, unknown>,
  ): Promise<{ success: true; onConnected: { ok: boolean; routingKeyCount: number } }> {
    logger.info({ pluginId, organizationId }, "OAuth code exchange started");

    const { instance, oauth2Method, clientId, clientSecret, endpointPolicy } =
      await this.resolveOAuthContext(organizationId, pluginId);

    if (!oauth2Method.tokenUrl) {
      throw new TRPCError({ code: "BAD_REQUEST", message: `OAuth2 method missing tokenUrl` });
    }
    if (!clientSecret) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: `OAuth client secret not configured for plugin ${pluginId}`,
      });
    }

    assertOAuthEndpoint(oauth2Method.tokenUrl, endpointPolicy);
    const url = new URL(oauth2Method.tokenUrl);
    url.searchParams.set("client_id", clientId);
    url.searchParams.set("client_secret", clientSecret);
    url.searchParams.set("code", code);

    // Never log `url` — it carries the client secret.
    const response = await safeFetch(url.toString(), {
      method: "GET",
      timeoutMs: TOKEN_REQUEST_TIMEOUT_MS,
    });
    if (!response.ok) {
      const errorText = await response.text();
      logger.warn(
        { pluginId, organizationId, status: response.status, errorText },
        "OAuth code exchange failed",
      );
      throw new TRPCError({ code: "BAD_REQUEST", message: "OAuth code exchange failed" });
    }

    const data = (await response.json()) as {
      access_token?: unknown;
      token_type?: unknown;
      expires_in?: unknown;
      scope?: unknown;
    };
    const accessToken = asCredentialString(data.access_token);
    if (!accessToken) {
      logger.warn({ pluginId, organizationId }, "OAuth code exchange returned no access_token");
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "OAuth code exchange returned no access token",
      });
    }

    // Meta business tokens have no expiry; only compute expires_at when given.
    const expiresIn = tokenLifetimeSeconds(data.expires_in);
    const tokens: OAuthTokenData = {
      access_token: accessToken,
      token_type: asCredentialString(data.token_type) ?? "Bearer",
      expires_in: expiresIn,
      expires_at: expiresIn ? Math.floor(Date.now() / 1000) + expiresIn : undefined,
      scope: asCredentialString(data.scope) ?? undefined,
      extra: tokenResponseExtras(data),
    };

    await this.storeTokens(organizationId, pluginId, tokens, oauth2Method.scopes);
    logger.info({ pluginId, organizationId }, "OAuth code exchange completed, tokens stored");

    await this.stopWorkerForNewCredentials(organizationId, pluginId);
    const onConnected = await this.runOnConnected(
      organizationId,
      pluginId,
      instance.config,
      extras,
    );
    return { success: true, onConnected };
  }

  /**
   * A running worker was started without these credentials (its onStart saw
   * "not connected"), and workers only read their auth state when they start.
   * Stop it so the next start (onConnected) runs onStart with the new token:
   * e.g. the Shopify plugin writes the App Store app's metafields and starts
   * its MCP server there.
   */
  private async stopWorkerForNewCredentials(
    organizationId: string,
    pluginId: string,
  ): Promise<void> {
    try {
      await pluginManagerService.stopPluginWorker(organizationId, pluginId);
    } catch (err) {
      logger.warn({ err, organizationId, pluginId }, "Failed to restart worker after OAuth");
    }
  }

  /**
   * Generate authorization URL for OAuth flow
   */
  async initiateOAuth(
    pluginId: string,
    organizationId: string,
    userId: string,
    returnTo?: string,
  ): Promise<{ authorizationUrl: string; state: string; binding: string }> {
    logger.info({ pluginId, organizationId, userId }, "OAuth initiate started");

    const { plugin, oauth2Method, clientId, clientSecret, resolved, endpointPolicy } =
      await this.resolveOAuthContext(organizationId, pluginId);

    // Client-flow plugins obtain the code in their own UI (completeWithCode).
    if (oauth2Method.connectFlow === "client") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "This plugin connects from its settings page",
      });
    }

    // Validate required OAuth fields
    if (!oauth2Method.authorizationUrl || !oauth2Method.tokenUrl) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: `OAuth2 method missing required fields (authorizationUrl or tokenUrl)`,
      });
    }

    // Extract OAuth configuration from metadata
    const oauthConfig: OAuthManifestConfig = {
      authorizationUrl: oauth2Method.authorizationUrl,
      tokenUrl: oauth2Method.tokenUrl,
      scopes: oauth2Method.scopes || [],
      optionalScopes: oauth2Method.optionalScopes,
      pkce: true, // Always use PKCE for security
      authorizationParams: oauth2Method.authorizationParams,
      scopeSeparator: oauth2Method.scopeSeparator,
      tokenExchange: oauth2Method.tokenExchange,
      tokenRefresh: oauth2Method.tokenRefresh,
      clientIdParam: oauth2Method.clientIdParam,
    };

    // Note: client_secret is optional (for CIMD, client_id is the redirect URI itself)
    const validCredentials = { clientId, clientSecret };

    // Generate state nonce
    const nonce = oauthStateService.generateNonce();
    logger.debug("Generated OAuth state nonce");

    // Generate PKCE if required
    let codeVerifier: string | undefined;
    let codeChallenge: string | undefined;
    if (oauthConfig.pkce) {
      const pkce = oauthStateService.generatePKCE();
      codeVerifier = pkce.codeVerifier;
      codeChallenge = pkce.codeChallenge;
      logger.debug("PKCE enabled, code challenge generated");
    }

    // The caller hands this to the browser that asked (see setBindingCookie); only its
    // hash is kept, so the stored state alone cannot complete the connect.
    const binding = crypto.randomBytes(32).toString("base64url");

    // Store state in Redis
    await oauthStateService.storeState({
      pluginId,
      organizationId,
      userId,
      nonce,
      bindingHash: sha256Hex(binding),
      codeVerifier,
      createdAt: Date.now(),
      returnTo,
    });
    logger.debug("OAuth state stored in Redis");

    // Resolve the {shop} / {client_id} placeholders in the authorize URL.
    oauthConfig.authorizationUrl = substituteUrlPlaceholders(oauthConfig.authorizationUrl, {
      shopDomain: resolved.values.shopDomain,
      clientId,
    });
    assertOAuthEndpoint(oauthConfig.authorizationUrl, endpointPolicy);

    // Build authorization URL
    // The client id goes first, under the name the provider uses for it; the
    // parameters core owns are set after it, so that name cannot replace one.
    const redirectUri = this.getRedirectUri(plugin, oauth2Method);
    const params = new URLSearchParams();
    params.set(oauthConfig.clientIdParam || "client_id", validCredentials.clientId);
    params.set("redirect_uri", redirectUri);
    params.set("response_type", "code");
    params.set("state", nonce);

    // Add required scopes. Most providers use a space delimiter (OAuth 2.0
    // standard); some (e.g. Instagram Business Login) require a comma.
    const scopeSeparator = oauthConfig.scopeSeparator ?? " ";
    if (oauthConfig.scopes && oauthConfig.scopes.length > 0) {
      params.append("scope", oauthConfig.scopes.join(scopeSeparator));
    }

    // Add optional scopes as a separate parameter
    if (oauthConfig.optionalScopes && oauthConfig.optionalScopes.length > 0) {
      params.append("optional_scope", oauthConfig.optionalScopes.join(scopeSeparator));
    }

    if (codeChallenge) {
      params.append("code_challenge", codeChallenge);
      params.append("code_challenge_method", "S256");
    }

    // Merge plugin-declared extra authorize params (e.g. config_id), skipping any
    // reserved security keys so a plugin cannot override them.
    if (oauthConfig.authorizationParams) {
      const reservedParams = new Set([
        "client_id",
        "redirect_uri",
        "response_type",
        "state",
        "scope",
        "optional_scope",
        "code_challenge",
        "code_challenge_method",
      ]);
      for (const [key, value] of Object.entries(oauthConfig.authorizationParams)) {
        if (reservedParams.has(key) || params.has(key)) {
          logger.warn(
            { pluginId, param: key },
            "Skipping reserved/duplicate authorizationParam from plugin",
          );
          continue;
        }
        params.append(key, value);
      }
    }

    // Convert to string and replace + with %20 for proper URL encoding (RFC 3986)
    const authorizationUrl = `${oauthConfig.authorizationUrl}?${params.toString().replace(/\+/g, "%20")}`;

    logger.info({ pluginId }, "OAuth authorization URL generated");

    logger.debug(
      {
        organizationId,
        userId,
        nonce: nonce.substring(0, 8) + "...",
      },
      `Initiated OAuth flow for plugin ${pluginId}`,
    );

    return { authorizationUrl, state: nonce, binding };
  }

  /**
   * Give the binding of a connect to the browser that started it. Call it only on the
   * response to the signed-in user who asked for the connect.
   */
  setBindingCookie(res: Response, state: string, binding: string): void {
    res.cookie(bindingCookieName(state), binding, {
      ...bindingCookieOptions(),
      maxAge: STATE_TTL_SECONDS * 1000,
    });
    res.setHeader("Cache-Control", "no-store");
  }

  /** The binding this browser holds for the connect a callback names, removed from the browser. */
  takeBindingCookie(req: Request, res: Response, state: string): string | undefined {
    const name = bindingCookieName(state);
    for (const part of (req.headers.cookie ?? "").split(";")) {
      const separator = part.indexOf("=");
      if (separator === -1 || part.slice(0, separator).trim() !== name) continue;
      res.clearCookie(name, bindingCookieOptions());
      return part.slice(separator + 1).trim() || undefined;
    }
    return undefined;
  }

  /**
   * Where to send a merchant who installed the app from the provider's side
   * (an app store's Install button), so the callback carries a code but no
   * state of ours.
   *
   * That code is never exchanged: without our state nothing ties it to the
   * person in this browser, so accepting it would let anyone attach a store of
   * their choosing to whoever follows the link. Instead the merchant goes to
   * the dashboard's connect link, signs in or signs up there, and the normal
   * flow (with state) runs against the provider, which has the app approved
   * already.
   *
   * Returns the dashboard path, or null when the plugin did not declare
   * `oauthProviderInstall` in its manifest (read from package.json at startup,
   * so it is known before any worker of the plugin has run).
   */
  async providerInstallPath(pluginId: string): Promise<string | null> {
    const plugin = await pluginRegistryRepository.findByPluginId(pluginId);
    const oauth2Method = plugin?.metadata?.authMethods?.find(
      (method: AuthMethodDescriptor) => method.type === "oauth2",
    );
    const optedIn = (plugin?.manifest as HayPluginManifest | undefined)?.oauthProviderInstall;
    if (!optedIn || !oauth2Method || oauth2Method.connectFlow === "client") {
      return null;
    }
    return `/integrations/plugins/${encodeURIComponent(pluginId)}?connect=1`;
  }

  /**
   * Handle OAuth callback and exchange code for tokens
   */
  async handleCallback(
    code: string,
    state: string,
    /** What the calling browser holds for this connect (see takeBindingCookie). */
    binding: string | undefined,
    error?: string,
    /** The callback's query string, for plugins that read a declared parameter from it. */
    callbackParams: Record<string, unknown> = {},
  ): Promise<{
    success: boolean;
    pluginId?: string;
    organizationId?: string;
    error?: string;
    returnTo?: string;
  }> {
    logger.info(
      { codeProvided: !!code, stateProvided: !!state, hasError: !!error },
      "OAuth callback received",
    );

    if (error) {
      logger.warn({ error: String(error).slice(0, 200) }, "OAuth provider returned error");
      // Consume the state anyway so the page that started the connect (e.g. the
      // Shopify app) gets the merchant back with the reason.
      const cancelled = state
        ? await oauthStateService.retrieveState(state).catch(() => null)
        : null;
      return { success: false, error, returnTo: cancelled?.returnTo };
    }

    // Retrieve state from Redis (one-time use)
    logger.debug("Retrieving OAuth state from Redis");
    const oauthState = await oauthStateService.retrieveState(state);

    if (!oauthState) {
      logger.warn(
        { statePrefix: String(state).slice(0, 8) },
        "OAuth state not found in Redis or expired",
      );
      return { success: false, error: "Invalid or expired state" };
    }

    logger.debug(
      {
        pluginId: oauthState.pluginId,
        organizationId: oauthState.organizationId,
        userId: oauthState.userId,
        hasCodeVerifier: !!oauthState.codeVerifier,
      },
      "OAuth state retrieved from Redis",
    );

    const { pluginId, organizationId, codeVerifier } = oauthState;

    // The connect must come back in the browser that started it. Nothing is exchanged or
    // stored otherwise, and the browser is not sent on to the page the connect named.
    const expected = Buffer.from(oauthState.bindingHash ?? "");
    const given = Buffer.from(sha256Hex(binding ?? ""));
    if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) {
      logger.warn(
        { pluginId, organizationId, userId: oauthState.userId, bindingProvided: !!binding },
        "OAuth callback refused: not the browser that started the connect",
      );
      // Imported here: the audit log loads the data source, which reads config on load.
      const { auditLogService } = await import("@server/services/audit-log.service");
      await auditLogService.record({
        organizationId,
        userId: oauthState.userId,
        action: "plugin.oauth.callback_refused",
        resource: "plugin",
        metadata: { pluginId, bindingProvided: !!binding },
      });
      return {
        success: false,
        error: "This connection was not started in this browser. Start it again from Hay.",
      };
    }

    try {
      logger.debug({ pluginId }, "Loading plugin for OAuth callback");
      const context = await this.resolveOAuthContext(organizationId, pluginId);
      const { plugin, oauth2Method, clientId, clientSecret, endpointPolicy, clientIdSource } =
        context;

      // Validate required OAuth fields
      if (!oauth2Method.tokenUrl) {
        throw new TRPCError({ code: "BAD_REQUEST", message: `OAuth2 method missing tokenUrl` });
      }

      // Providers with one accounts server per region name the user's on the
      // callback; the code is only valid there.
      const originParam = oauth2Method.tokenHostFromCallbackParam;
      const namedOrigin = originParam ? callbackParams[originParam] : undefined;
      const tokenOrigin =
        namedOrigin === undefined || namedOrigin === ""
          ? undefined
          : parseTokenOrigin(namedOrigin, context.declaredHostsPolicy);

      // Extract OAuth configuration from metadata. tokenExchange must be carried
      // over: it is the post-callback transform (e.g. Instagram short → long-lived).
      const oauthConfig: OAuthManifestConfig = {
        authorizationUrl: oauth2Method.authorizationUrl || "",
        tokenUrl: oauth2Method.tokenUrl,
        scopes: oauth2Method.scopes || [],
        optionalScopes: oauth2Method.optionalScopes,
        pkce: true,
        tokenExchange: oauth2Method.tokenExchange,
        tokenRequestFormat: oauth2Method.tokenRequestFormat,
        tokenEndpointAuth: oauth2Method.tokenEndpointAuth,
        tokenRequestHeaders: oauth2Method.tokenRequestHeaders,
        tokenResponse: oauth2Method.tokenResponse,
        codeParam: oauth2Method.codeParam,
        codeGrantType: oauth2Method.codeGrantType,
      };

      logger.debug({ tokenUrl: oauthConfig.tokenUrl }, "OAuth token URL resolved");

      const validCredentials = { clientId, clientSecret };

      // Resolve the {shop} / {client_id} placeholders in the token URL, and
      // the accounts server when the callback named one.
      const tokenEndpoint = this.prepareTokenEndpoint(oauthConfig.tokenUrl, context, tokenOrigin);
      oauthConfig.tokenUrl = tokenEndpoint.url;

      const appAccess = this.applicationAccess(plugin, oauth2Method, clientIdSource);
      if (appAccess && !appAccess.signingKey) {
        logger.warn(
          { pluginId, env: appAccess.assertion.privateKeyEnv },
          "Application access is not configured (key env var unset); keeping the token from this connect",
        );
      }
      const useAppTokens = !!appAccess?.signingKey;

      logger.info("Exchanging authorization code for tokens");
      // Exchange code for tokens
      const tokens = await this.exchangeCodeForTokens(
        code,
        oauthConfig,
        validCredentials,
        this.getRedirectUri(plugin, oauth2Method),
        codeVerifier,
        tokenEndpoint.envHeaders,
        useAppTokens ? appAccess.assertion.codeExchangeParams : undefined,
      );
      tokens.token_origin = tokenOrigin;
      logger.info(
        {
          hasAccessToken: !!tokens.access_token,
          hasRefreshToken: !!tokens.refresh_token,
          expiresIn: tokens.expires_in,
          tokenType: tokens.token_type,
          scope: tokens.scope,
        },
        "Tokens received from provider",
      );

      // Optional one-time token transform (e.g. Instagram short-lived → long-lived).
      // Done here, server-side, because it may need the client secret. A failure
      // fails the connect: the original token is short-lived (Instagram: 1 hour)
      // and cannot be refreshed, so keeping it would leave a channel that shows
      // "Connected" but stops working an hour later.
      if (oauthConfig.tokenExchange && tokens.access_token) {
        let exchanged: { access_token: string; expires_in?: number; token_type?: string };
        try {
          exchanged = await this.performTokenOp(
            oauthConfig.tokenExchange,
            tokens.access_token,
            validCredentials.clientId,
            validCredentials.clientSecret,
            endpointPolicy,
          );
        } catch (error) {
          logger.error(
            { err: error instanceof Error ? error.message : String(error), pluginId },
            "Token exchange transform failed",
          );
          throw new Error(
            "The provider gave a short-lived token and Hay could not swap it for a long-lived one. Try connecting again.",
          );
        }
        tokens.access_token = exchanged.access_token;
        tokens.expires_in = exchanged.expires_in;
        tokens.expires_at = exchanged.expires_in
          ? Math.floor(Date.now() / 1000) + exchanged.expires_in
          : undefined;
        tokens.token_type = exchanged.token_type || tokens.token_type;
        logger.info(
          { expiresIn: tokens.expires_in },
          "Token exchange transform applied (long-lived token obtained)",
        );
      }

      // Combine required and optional scopes for storage
      const allScopes: string[] = [];
      if (oauthConfig.scopes && oauthConfig.scopes.length > 0) {
        allScopes.push(...oauthConfig.scopes);
      }
      if (oauthConfig.optionalScopes && oauthConfig.optionalScopes.length > 0) {
        allScopes.push(...oauthConfig.optionalScopes);
      }

      // Store tokens in plugin instance config
      logger.debug({ scopes: allScopes }, "Storing tokens in database");
      // With application access the exchange's refresh token is dropped: core
      // renews from the signing key, against the token URL just authorized.
      if (useAppTokens) tokens.refresh_token = undefined;
      const reportStoreConnected = await watchStoreConnection(
        organizationId,
        oauthState.userId,
        pluginId,
      );
      await this.storeTokens(
        organizationId,
        pluginId,
        tokens,
        allScopes,
        useAppTokens ? { tokenUrl: oauthConfig.tokenUrl } : undefined,
      );
      logger.info("Tokens stored successfully");
      await reportStoreConnected();

      await this.stopWorkerForNewCredentials(organizationId, pluginId);

      // Run the plugin's optional onConnected lifecycle hook. The plugin (not
      // core) performs any provider call it needs with the fresh credentials and
      // returns opaque routing keys for core to persist. Failures here must NOT
      // fail the OAuth callback — log and continue.
      await this.runOnConnected(organizationId, pluginId, context.instance.config);

      logger.debug({ organizationId }, `OAuth callback successful for plugin ${pluginId}`);

      logger.info({ pluginId, organizationId }, "OAuth callback completed successfully");
      return { success: true, pluginId, organizationId, returnTo: oauthState.returnTo };
    } catch (error) {
      logger.error(
        {
          err: error instanceof Error ? error : new Error(String(error)),
          pluginId,
          organizationId,
        },
        "OAuth callback failed",
      );
      logger.error(
        {
          err: error,
          pluginId,
          organizationId,
        },
        `OAuth callback failed`,
      );
      return {
        success: false,
        error: error instanceof Error ? error.message : "Token exchange failed",
        returnTo: oauthState.returnTo,
      };
    }
  }

  /**
   * Exchange authorization code for access token
   */
  /**
   * Execute a declarative token operation (exchange or refresh) as a single GET:
   *   {url}?grant_type={grantType}&[client_secret=…&]{tokenParam}={accessToken}
   * Returns the new access token (and optional expiry/type) from the JSON body.
   * Used for non-standard provider flows like Instagram's ig_exchange_token /
   * ig_refresh_token, which don't fit the OAuth2 refresh_token grant.
   */
  private async performTokenOp(
    op: {
      url: string;
      grantType: string;
      tokenParam: string;
      includeClientSecret?: boolean;
      includeClientId?: boolean;
    },
    accessToken: string,
    clientId: string | null,
    clientSecret: string | null,
    endpointPolicy: OAuthEndpointPolicy,
  ): Promise<{ access_token: string; expires_in?: number; token_type?: string }> {
    assertOAuthEndpoint(op.url, endpointPolicy);
    const url = new URL(op.url);
    url.searchParams.set("grant_type", op.grantType);
    url.searchParams.set(op.tokenParam, accessToken);
    if (op.includeClientId && clientId) {
      url.searchParams.set("client_id", clientId);
    }
    if (op.includeClientSecret && clientSecret) {
      url.searchParams.set("client_secret", clientSecret);
    }

    const response = await safeFetch(url.toString(), {
      method: "GET",
      timeoutMs: TOKEN_REQUEST_TIMEOUT_MS,
    });
    if (!response.ok) {
      const errorText = await response.text();
      logger.warn(
        { status: response.status, errorText: errorText.slice(0, 500) },
        "Token op failed",
      );
      throw new Error(`Token op (${op.grantType}) failed (${response.status})`);
    }

    const data = await response.json();
    if (!data.access_token) {
      throw new Error(`Token op (${op.grantType}) returned no access_token`);
    }
    return {
      access_token: data.access_token,
      expires_in: tokenLifetimeSeconds(data.expires_in),
      token_type: data.token_type,
    };
  }

  private async exchangeCodeForTokens(
    code: string,
    oauthConfig: OAuthManifestConfig,
    credentials: { clientId: string; clientSecret: string | null },
    redirectUri: string,
    codeVerifier?: string,
    envHeaders?: Record<string, string>,
    extraFields?: Record<string, string>,
  ): Promise<OAuthTokenData> {
    // Form-encoded per OAuth 2.0 unless the plugin declares a JSON exchange.
    // A plugin may declare another grant type for providers whose code exchange
    // is not the standard one (e.g. a code swapped for a permanent API key).
    const grantType = oauthConfig.codeGrantType || "authorization_code";
    const json = oauthConfig.tokenRequestFormat === "json";
    const request = buildTokenRequest(
      {
        grant_type: grantType,
        [oauthConfig.codeParam || "code"]: code,
        redirect_uri: redirectUri,
      },
      credentials,
      oauthConfig,
      {
        accept: true,
        trailingFields: {
          ...Object.fromEntries(
            Object.entries(extraFields ?? {}).filter(([key]) => !RESERVED_TOKEN_FIELDS.has(key)),
          ),
          ...(codeVerifier ? { code_verifier: codeVerifier } : {}),
        },
        envHeaders,
      },
    );

    logger.debug(
      {
        tokenUrl: oauthConfig.tokenUrl,
        grantType,
        format: json ? "json" : "form",
        redirectUri,
        hasClientSecret: !!credentials.clientSecret,
        hasCodeVerifier: !!codeVerifier,
      },
      "Token exchange request",
    );

    const response = await safeFetch(oauthConfig.tokenUrl, {
      timeoutMs: TOKEN_REQUEST_TIMEOUT_MS,
      method: "POST",
      headers: request.headers,
      body: request.body,
    });

    logger.debug(
      { status: response.status, statusText: response.statusText },
      "Token exchange response received",
    );

    if (!response.ok) {
      const errorText = await response.text();
      logger.error(
        { status: response.status, errorText: errorText.slice(0, 500) },
        "Token exchange failed",
      );
      throw new Error(`Token exchange failed (${response.status})`);
    }

    const data = readTokenResponse(await response.json(), oauthConfig.tokenResponse);
    logger.debug(
      {
        hasAccessToken: !!data.access_token,
        hasRefreshToken: !!data.refresh_token,
        expiresIn: data.expires_in,
        tokenType: data.token_type,
      },
      "Token exchange response parsed",
    );

    // Calculate expires_at if expires_in is provided
    const expiresIn = tokenLifetimeSeconds(data.expires_in);
    let expiresAt: number | undefined;
    if (expiresIn) {
      expiresAt = Math.floor(Date.now() / 1000) + expiresIn;
    }

    return {
      access_token: data.access_token,
      refresh_token: data.refresh_token,
      expires_in: expiresIn,
      expires_at: expiresAt,
      token_type: data.token_type || "Bearer",
      scope: data.scope,
      extra: tokenResponseExtras(data),
    };
  }

  /**
   * Store OAuth tokens in plugin instance config
   */
  private async storeTokens(
    organizationId: string,
    pluginId: string,
    tokens: OAuthTokenData,
    scopes?: string[],
    appGrant?: AuthState["appGrant"],
  ): Promise<void> {
    logger.debug({ pluginId, organizationId }, "Storing OAuth tokens");

    const plugin = await pluginRegistryRepository.findByPluginId(pluginId);
    if (!plugin) {
      throw new Error(`Plugin ${pluginId} not found`);
    }

    logger.debug({ pluginRegistryId: plugin.id }, "Plugin registry entry found");

    // Get or create instance (pass string pluginId, not UUID)
    const instance = await pluginInstanceRepository.findByOrgAndPlugin(organizationId, pluginId);
    logger.debug(
      {
        instanceFound: !!instance,
        instanceId: instance?.id,
        enabled: instance?.enabled,
        authMethod: instance?.authMethod,
        hasConfig: !!instance?.config,
      },
      "Plugin instance lookup result",
    );

    // Build authState - the standard way to store OAuth tokens
    // The authState format is what the plugin SDK expects via ctx.auth.get()
    // NOTE: Do NOT manually encrypt here - use updateAuthState() which uses .save()
    // and triggers the TypeORM AuthStateEncryptedTransformer automatically.
    // Provider extras (e.g. a store id the plugin needs for every API path) go
    // first so core's own keys always win.
    const authState = {
      methodId: `${pluginId}-oauth`, // Convention: {pluginId}-oauth
      credentials: {
        ...tokens.extra,
        accessToken: tokens.access_token, // Plain text - transformer will encrypt
        refreshToken: tokens.refresh_token || undefined, // Plain text - transformer will encrypt
        expiresAt: tokens.expires_at,
        issuedAt: Math.floor(Date.now() / 1000),
        connectedAt: Math.floor(Date.now() / 1000),
        tokenType: tokens.token_type || "Bearer",
        scope: tokens.scope || scopes?.join(" "),
      },
      // A fresh connection replaces the whole state, so an earlier accounts
      // server never outlives the account it belonged to.
      ...(tokens.token_origin ? { oauthTokenOrigin: tokens.token_origin } : {}),
      ...(appGrant ? { appGrant } : {}),
    };

    if (instance) {
      logger.debug({ instanceId: instance.id }, "Updating existing instance auth state");

      // Update authState using updateAuthState which uses .save() to trigger transformer
      await pluginInstanceRepository.updateAuthState(
        instance.id,
        instance.organizationId,
        authState,
      );
      logger.debug({ enabled: instance.enabled }, "Auth state updated via updateAuthState");
    } else {
      logger.debug("Creating new instance with enabled=false");
      // Create new instance - upsertInstance uses .save() which triggers transformer
      await pluginInstanceRepository.upsertInstance(organizationId, pluginId, {
        authMethod: "oauth",
        authState,
        enabled: false, // Don't auto-enable
      });
      logger.debug("New plugin instance created");
    }
    logger.info({ pluginId, organizationId }, "OAuth tokens stored successfully");
  }

  /**
   * Run the plugin's optional `onConnected` lifecycle hook and persist any
   * routing keys it returns.
   *
   * Core stays plugin-agnostic: it starts the worker, POSTs the freshly-stored
   * auth state to the worker's `/on-connected` endpoint, and persists whatever
   * opaque strings the plugin returns. Any failure is swallowed (logged) so the
   * OAuth flow always succeeds; the returned `ok` lets callers surface a
   * connected-but-not-routable state.
   *
   * `connectConfig` is the instance config the code was exchanged with. The
   * hook derives routing keys from it, so an edit made while the exchange was
   * in flight must not reach it.
   *
   * `extras` are untrusted client-supplied values (see `completeWithCode`).
   */
  private async runOnConnected(
    organizationId: string,
    pluginId: string,
    connectConfig: Record<string, unknown> | null | undefined,
    extras?: Record<string, unknown>,
  ): Promise<{ ok: boolean; routingKeyCount: number }> {
    try {
      // Reload the instance to get its id + freshly-stored (decrypted) auth state.
      const instance = await pluginInstanceRepository.findByOrgAndPlugin(organizationId, pluginId);
      if (!instance || !instance.authState) {
        logger.debug(
          { pluginId, organizationId },
          "No instance/authState for onConnected, skipping",
        );
        return { ok: false, routingKeyCount: 0 };
      }

      // Server-only config fields (e.g. OAuth client secrets) never leave core.
      const plugin = await pluginRegistryRepository.findByPluginId(pluginId);
      const configSchema = (plugin?.metadata?.configSchema ?? {}) as Record<
        string,
        ConfigFieldDescriptor
      >;
      const config = resolveConfigForWorker(
        connectConfig ?? {},
        configSchema,
        configEnvAllowList(plugin),
      );

      const worker = await pluginManagerService.startPluginWorker(organizationId, pluginId);

      const callHook = () =>
        workerFetch(worker.port, "/on-connected", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ config, extras }),
          signal: AbortSignal.timeout(WORKER_HOOK_TIMEOUT_MS),
        });
      // A worker started by this connect answers 503 until its start hook has run.
      let response = await callHook();
      for (
        let attempt = 0;
        response.status === 503 && attempt < WORKER_STARTING_RETRIES;
        attempt++
      ) {
        await new Promise((resolve) => setTimeout(resolve, WORKER_STARTING_RETRY_MS));
        response = await callHook();
      }

      if (!response.ok) {
        const errorText = await response.text();
        logger.warn(
          { pluginId, organizationId, status: response.status, errorText },
          "onConnected hook returned non-OK status, skipping route persistence",
        );
        return { ok: false, routingKeyCount: 0 };
      }

      // A fresh connection ends any earlier "channel failing" state (D13-11).
      const { channelHealthService } = await import("./channel-health.service");
      await channelHealthService.markOk(organizationId, pluginId).catch((error: unknown) => {
        logger.warn({ err: error, pluginId, organizationId }, "Could not clear channel health");
      });

      const result = (await response.json()) as {
        routingKeys?: unknown;
        account?: unknown;
        credentials?: unknown;
      };
      const routingKeys = Array.isArray(result?.routingKeys)
        ? result.routingKeys.filter((k): k is string => typeof k === "string" && k.length > 0)
        : [];

      // Account + plugin-derived credentials are persisted together in one write.
      const account = parseConnectedAccount(result?.account);
      const credentials = parseConnectedCredentials(result?.credentials);
      if (account || credentials) {
        await pluginInstanceRepository.updateAuthState(instance.id, instance.organizationId, {
          ...instance.authState,
          ...(account ? { account } : {}),
          credentials: { ...instance.authState.credentials, ...credentials },
        });
      }

      if (routingKeys.length === 0) {
        logger.debug({ pluginId, organizationId }, "onConnected returned no routing keys");
        return { ok: true, routingKeyCount: 0 };
      }

      // An account (e.g. a Shopify store) belongs to one Hay organization, so a
      // core plugin's fresh authorization moves its keys here. Other plugins
      // assert their own keys and cannot take one another organization holds.
      const claim = await pluginWebhookRouteRepository.claimRoutes(
        pluginId,
        organizationId,
        instance.id,
        routingKeys,
        { allowTransfer: plugin?.sourceType === "core" },
      );
      if (claim.conflicts.length > 0) {
        logger.error(
          { pluginId, organizationId, conflicts: claim.conflicts },
          "onConnected returned routing keys held by another organization",
        );
        return { ok: false, routingKeyCount: 0 };
      }

      // The provider account was just authorized for this organization, so a
      // previous organization left with none of its accounts is disconnected:
      // otherwise its worker keeps using its token (for Shopify it rewrites the
      // store's metafields back to the old organization on every start).
      for (const {
        pluginInstanceId: previousInstanceId,
        organizationId: previousOrgId,
      } of claim.previousOwners) {
        const remaining = await pluginWebhookRouteRepository.countForInstance(previousInstanceId);
        if (remaining > 0) continue;
        try {
          await this.revokeOAuth(previousOrgId, pluginId);
        } catch (err) {
          logger.warn(
            { err, pluginId, previousOrgId },
            "Could not disconnect the account's previous organization",
          );
          continue;
        }
        logger.warn(
          { pluginId, organizationId, previousOrgId },
          "Account moved to another organization; previous connection revoked",
        );
      }

      logger.info(
        { pluginId, organizationId, routingKeyCount: routingKeys.length },
        "Persisted routing keys from onConnected hook",
      );
      return { ok: true, routingKeyCount: routingKeys.length };
    } catch (error) {
      logger.warn(
        {
          err: error instanceof Error ? error : new Error(String(error)),
          pluginId,
          organizationId,
        },
        "onConnected hook failed; continuing OAuth callback without routing keys",
      );
      return { ok: false, routingKeyCount: 0 };
    }
  }

  /**
   * Revoke OAuth connection
   */
  async revokeOAuth(organizationId: string, pluginId: string): Promise<void> {
    const plugin = await pluginRegistryRepository.findByPluginId(pluginId);
    if (!plugin) {
      throw new Error(`Plugin ${pluginId} not found`);
    }

    const instance = await pluginInstanceRepository.findByOrgAndPlugin(organizationId, pluginId);
    if (!instance) {
      throw new Error(`Plugin instance not found`);
    }

    // Clear authState + authMethod. Must use an explicit NULL clear: TypeORM's
    // .update() ignores `undefined`, so the previous code was a silent no-op and
    // the connection never actually disconnected.
    await pluginInstanceRepository.clearAuthState(instance.id, organizationId);

    // Provider webhooks for this instance's accounts must stop reaching the org,
    // and the running worker still holds the revoked token in memory.
    await pluginWebhookRouteRepository.clearForInstance(instance.id);
    await pluginManagerService
      .stopPluginWorker(organizationId, pluginId)
      .catch((err) =>
        logger.warn({ err, organizationId, pluginId }, "Failed to stop worker on revoke"),
      );

    logger.info({ organizationId, pluginId }, "OAuth revoked");
  }

  /**
   * Get OAuth connection status
   * Reads from authState (the standard storage location)
   */
  async getConnectionStatus(
    organizationId: string,
    pluginId: string,
  ): Promise<OAuthConnectionStatus> {
    const plugin = await pluginRegistryRepository.findByPluginId(pluginId);
    if (!plugin) {
      return { connected: false, error: "Plugin not found" };
    }

    const instance = await pluginInstanceRepository.findByOrgAndPlugin(organizationId, pluginId);
    if (!instance || !instance.authState?.credentials) {
      return { connected: false };
    }

    try {
      // authState is automatically decrypted by TypeORM transformer
      const credentials = instance.authState.credentials;

      if (!credentials.accessToken) {
        return { connected: false };
      }

      // expiresAt is epoch seconds. A token whose expiry has already passed
      // could not be refreshed (e.g. revoked on the provider, or the refresh
      // job hasn't run) — surface it so the UI can prompt a reconnect.
      const expiresAt = credentials.expiresAt as number | undefined;
      const expired = typeof expiresAt === "number" && expiresAt < Math.floor(Date.now() / 1000);

      return {
        connected: true,
        expired,
        expiresAt,
        connectedAt: credentials.connectedAt as number | undefined,
        account: instance.authState.account,
      };
    } catch (error) {
      return {
        connected: false,
        error: error instanceof Error ? error.message : "Failed to read OAuth data",
      };
    }
  }

  /**
   * Refresh OAuth access token
   */
  async refreshToken(
    organizationId: string,
    pluginId: string,
    options: { onlyIfExpiringWithinSeconds?: number } = {},
  ): Promise<OAuthTokenData | null> {
    // One refresh at a time per account: providers that rotate refresh tokens
    // reject a second use of the same token.
    return runExclusive(`${organizationId}:${pluginId}`, () =>
      this.refreshTokenExclusive(organizationId, pluginId, options),
    );
  }

  /**
   * Runs with the account's refresh lock held, so the instance read here is the
   * one a refresh that just finished has written. Returns null, without calling
   * the provider, when the caller asked for a refresh only if the access token
   * is about to expire and it no longer is.
   */
  private async refreshTokenExclusive(
    organizationId: string,
    pluginId: string,
    options: { onlyIfExpiringWithinSeconds?: number },
  ): Promise<OAuthTokenData | null> {
    const context = await this.resolveOAuthContext(organizationId, pluginId);
    const { instance, oauth2Method, clientId, clientSecret, endpointPolicy } = context;
    const storedTokenOrigin = instance.authState?.oauthTokenOrigin;
    const keepTokenOrigin = storedTokenOrigin ? { oauthTokenOrigin: storedTokenOrigin } : {};

    const appAccess = this.applicationAccess(context.plugin, oauth2Method, context.clientIdSource);
    const appGrant = instance.authState?.appGrant;
    if (appAccess && (appGrant || this.awaitsApplicationToken(context.plugin, instance))) {
      return this.issueApplicationToken(context, appAccess, options);
    }
    // A grant left from the platform's app, on an organization that now uses its
    // own: nothing to renew with, and not an error that should stop its worker.
    if (appGrant && !appAccess) return null;
    // Asked about a token with no expiry that stays as it is (own app, key unset).
    if (
      oauth2Method.clientAssertion &&
      !instance.authState?.credentials?.expiresAt &&
      !instance.authState?.credentials?.refreshToken
    ) {
      return null;
    }

    const storedExpiresAt = instance.authState?.credentials?.expiresAt;
    if (
      options.onlyIfExpiringWithinSeconds !== undefined &&
      typeof storedExpiresAt === "number" &&
      storedExpiresAt - Math.floor(Date.now() / 1000) >= options.onlyIfExpiringWithinSeconds
    ) {
      return null;
    }

    // A plugin may declare a custom refresh strategy (e.g. Instagram's
    // ig_refresh_token) for providers that don't issue a standard refresh_token.
    const customRefresh = oauth2Method.tokenRefresh;

    // The standard refresh_token grant needs a refresh_token; a custom strategy
    // re-issues from the current access token instead.
    if (!customRefresh && !instance.authState?.credentials?.refreshToken) {
      throw new Error("OAuth not configured for this plugin instance");
    }

    // The refresh_token grant goes to the token URL unless the plugin names
    // another endpoint for it.
    const declaredRefreshUrl = oauth2Method.refreshTokenUrl || oauth2Method.tokenUrl;
    if (!customRefresh && !declaredRefreshUrl) {
      throw new Error(`OAuth2 method missing tokenUrl`);
    }

    const oldScope = instance.authState?.credentials?.scope;

    const validCredentials = { clientId, clientSecret };

    // Custom refresh strategy (declarative): a single GET that re-issues from the
    // current access token. No refresh_token involved (e.g. Instagram).
    if (customRefresh) {
      const currentAccessToken = instance.authState?.credentials?.accessToken as string | undefined;
      if (!currentAccessToken) {
        throw new Error("No access token available for custom refresh");
      }
      const result = await this.performTokenOp(
        customRefresh,
        currentAccessToken,
        validCredentials.clientId,
        validCredentials.clientSecret,
        endpointPolicy,
      );
      const expiresAt = result.expires_in
        ? Math.floor(Date.now() / 1000) + result.expires_in
        : undefined;
      const newTokens: OAuthTokenData = {
        access_token: result.access_token,
        refresh_token: undefined,
        expires_in: result.expires_in,
        expires_at: expiresAt,
        token_type: result.token_type || "Bearer",
        scope: oldScope as string | undefined,
      };
      await pluginInstanceRepository.updateAuthState(instance.id, instance.organizationId, {
        methodId: `${pluginId}-oauth`,
        credentials: {
          // Keep connection data (token extras, onConnected credentials).
          ...instance.authState?.credentials,
          accessToken: newTokens.access_token,
          expiresAt: newTokens.expires_at,
          issuedAt: Math.floor(Date.now() / 1000),
          connectedAt: instance.authState?.credentials?.connectedAt,
          tokenType: newTokens.token_type,
          scope: newTokens.scope,
        },
        account: instance.authState?.account,
        ...keepTokenOrigin,
      });
      logger.debug({ organizationId, expiresAt }, `Custom token refresh for plugin ${pluginId}`);
      return newTokens;
    }

    // --- Standard OAuth2 refresh_token grant ---
    if (!declaredRefreshUrl) {
      throw new Error(`OAuth2 method missing tokenUrl`);
    }
    // Resolve the {shop} / {client_id} placeholders, as the code exchange does,
    // and go to the accounts server the connection was made at. The stored
    // origin is checked against the manifest again on every use.
    const tokenOrigin =
      oauth2Method.tokenHostFromCallbackParam && storedTokenOrigin
        ? parseTokenOrigin(storedTokenOrigin, context.declaredHostsPolicy)
        : undefined;
    const { url: refreshUrl, envHeaders } = this.prepareTokenEndpoint(
      declaredRefreshUrl,
      context,
      tokenOrigin,
    );
    // Get refresh token from authState (already decrypted by TypeORM transformer)
    const refreshToken = instance.authState!.credentials!.refreshToken as string;

    const request = buildTokenRequest(
      { grant_type: "refresh_token", refresh_token: refreshToken },
      validCredentials,
      oauth2Method,
      { envHeaders },
    );

    const response = await safeFetch(refreshUrl, {
      timeoutMs: TOKEN_REQUEST_TIMEOUT_MS,
      method: "POST",
      headers: request.headers,
      body: request.body,
    });

    if (!response.ok) {
      const errorText = await response.text();
      logger.warn(
        { pluginId, organizationId, status: response.status, errorText: errorText.slice(0, 500) },
        "Token refresh failed",
      );
      throw new Error(`Token refresh failed (${response.status})`);
    }

    const data = readTokenResponse(await response.json(), oauth2Method.tokenResponse);

    // Calculate expires_at
    const expiresIn = tokenLifetimeSeconds(data.expires_in);
    let expiresAt: number | undefined;
    if (expiresIn) {
      expiresAt = Math.floor(Date.now() / 1000) + expiresIn;
    }

    const newTokens: OAuthTokenData = {
      access_token: data.access_token,
      refresh_token: data.refresh_token || refreshToken, // Keep old if not provided
      expires_in: expiresIn,
      expires_at: expiresAt,
      token_type: data.token_type || "Bearer",
      scope: data.scope || (oldScope as string | undefined),
    };

    // Update authState with refreshed tokens
    // NOTE: Do NOT manually encrypt - use updateAuthState() which uses .save()
    // and triggers the TypeORM AuthStateEncryptedTransformer automatically.
    const authState = {
      methodId: `${pluginId}-oauth`,
      credentials: {
        // Keep connection data (token extras, onConnected credentials).
        ...instance.authState?.credentials,
        accessToken: newTokens.access_token, // Plain text - transformer will encrypt
        refreshToken: newTokens.refresh_token || undefined, // Plain text - transformer will encrypt
        expiresAt: newTokens.expires_at,
        issuedAt: Math.floor(Date.now() / 1000),
        connectedAt: instance.authState?.credentials?.connectedAt,
        tokenType: newTokens.token_type || "Bearer",
        scope: newTokens.scope,
      },
      account: instance.authState?.account,
      ...keepTokenOrigin,
    };

    await pluginInstanceRepository.updateAuthState(instance.id, instance.organizationId, authState);

    logger.debug({ organizationId }, `Token refreshed for plugin ${pluginId}`);

    return newTokens;
  }

  /**
   * Replace the connection's access token with a new application-only token,
   * moving a connection that predates application access over on the first call.
   * On any failure the stored credentials stay as they are.
   */
  private async issueApplicationToken(
    context: Awaited<ReturnType<OAuthService["resolveOAuthContext"]>>,
    appAccess: NonNullable<ReturnType<OAuthService["applicationAccess"]>>,
    options: { onlyIfExpiringWithinSeconds?: number },
  ): Promise<OAuthTokenData | null> {
    const { instance, oauth2Method, clientId, resolved, endpointPolicy, plugin } = context;
    const { assertion, signingKey } = appAccess;
    const stored = instance.authState!.credentials;
    const appGrant = instance.authState!.appGrant;

    const expiresAt = stored.expiresAt;
    if (
      appGrant &&
      options.onlyIfExpiringWithinSeconds !== undefined &&
      typeof expiresAt === "number" &&
      expiresAt - Math.floor(Date.now() / 1000) >= options.onlyIfExpiringWithinSeconds
    ) {
      return null;
    }
    if (!signingKey) {
      throw new Error(
        `Application access is not configured: set ${assertion.privateKeyEnv} on the server`,
      );
    }

    const urlValues = { shopDomain: resolved.values.shopDomain, clientId };
    const tokenUrl = substituteUrlPlaceholders(oauth2Method.tokenUrl || "", urlValues);
    assertOAuthEndpoint(tokenUrl, endpointPolicy);

    if (appGrant) {
      // The domain is a setting the organization can edit; the grant is not.
      if (appGrant.tokenUrl.toLowerCase() !== tokenUrl.toLowerCase()) {
        throw new Error("The configured account is not the one that was connected; reconnect");
      }
    } else {
      const check = assertion.existingTokenCheck!;
      const checkUrl = substituteUrlPlaceholders(check.url, urlValues);
      assertOAuthEndpoint(checkUrl, endpointPolicy);
      await assertTokenAccepted(checkUrl, check.header, stored.accessToken as string);
    }

    const token = await requestApplicationToken({ tokenUrl, clientId, signingKey });

    // A disconnect or reconnect during the requests above wins over this write.
    const current = await pluginInstanceRepository.findByOrgAndPlugin(
      instance.organizationId,
      plugin.pluginId,
    );
    if (!current?.authState || current.authState.credentials.accessToken !== stored.accessToken) {
      return null;
    }

    const scope = token.scope ?? (stored.scope as string | undefined);
    const { refreshToken: _dropped, ...kept } = current.authState.credentials;
    await pluginInstanceRepository.updateAuthState(instance.id, instance.organizationId, {
      ...current.authState,
      credentials: {
        ...kept,
        accessToken: token.accessToken,
        expiresAt: token.expiresAt,
        issuedAt: Math.floor(Date.now() / 1000),
        scope,
      },
      appGrant: { tokenUrl },
    });
    if (!appGrant) {
      logger.info(
        { organizationId: instance.organizationId, pluginId: plugin.pluginId },
        "Connection moved to application-only access",
      );
    }
    return {
      access_token: token.accessToken,
      expires_at: token.expiresAt,
      token_type: "Bearer",
      scope,
    };
  }
}

export const oauthService = new OAuthService();
