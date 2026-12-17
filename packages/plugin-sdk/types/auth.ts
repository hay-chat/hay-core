/**
 * Hay Plugin SDK - Auth System Types
 *
 * Types for plugin authentication including registration and runtime APIs.
 *
 * @module @hay/plugin-sdk/types/auth
 */

import type { ConfigFieldReference } from "./config";

/**
 * API Key authentication options.
 *
 * Configuration for API key-based authentication.
 *
 * @remarks
 * API key auth is the simplest form - just a single field (typically a secret key or token).
 * The `configField` must reference a field defined in `register.config()`.
 *
 * @example
 * ```typescript
 * register.config({
 *   apiKey: {
 *     type: 'string',
 *     required: true,
 *     encrypted: true,
 *     env: 'STRIPE_API_KEY',
 *   },
 * });
 *
 * register.auth.apiKey({
 *   id: 'apiKey',
 *   label: 'API Key',
 *   configField: 'apiKey',
 * });
 * ```
 *
 * @see PLUGIN.md Section 5.2.4 (lines 422-434)
 */
export interface ApiKeyAuthOptions {
  /**
   * Unique identifier for this auth method.
   *
   * @remarks
   * Used in `AuthState.methodId` to identify which method is active.
   *
   * @example "apiKey", "token", "secretKey"
   */
  id: string;

  /**
   * Human-readable label for UI.
   *
   * @example "API Key", "Secret Token"
   */
  label: string;

  /**
   * Name of the config field that holds the API key.
   *
   * @remarks
   * Must reference a field defined in `register.config()`.
   */
  configField: string;
}

/**
 * OAuth 2.0 authentication options.
 *
 * Configuration for OAuth 2.0-based authentication.
 *
 * @remarks
 * OAuth2 auth requires:
 * - Authorization and token URLs
 * - Client ID and secret (as config field references)
 * - Optional scopes
 *
 * The platform handles the OAuth flow and stores the resulting tokens.
 *
 * @example
 * ```typescript
 * register.config({
 *   clientId: {
 *     type: 'string',
 *     required: true,
 *     env: 'SHOPIFY_CLIENT_ID',
 *   },
 *   clientSecret: {
 *     type: 'string',
 *     required: true,
 *     encrypted: true,
 *     env: 'SHOPIFY_CLIENT_SECRET',
 *   },
 * });
 *
 * register.auth.oauth2({
 *   id: 'oauth',
 *   label: 'OAuth 2.0',
 *   authorizationUrl: 'https://accounts.shopify.com/oauth/authorize',
 *   tokenUrl: 'https://accounts.shopify.com/oauth/token',
 *   scopes: ['read_orders', 'write_products'],
 *   clientId: config.field('clientId'),
 *   clientSecret: config.field('clientSecret'),
 * });
 * ```
 *
 * @see PLUGIN.md Section 5.2.4 (lines 436-449)
 */
export interface OAuth2AuthOptions {
  /**
   * Unique identifier for this auth method.
   *
   * @example "oauth", "oauth2"
   */
  id: string;

  /**
   * Human-readable label for UI.
   *
   * @example "OAuth 2.0", "Connect with Shopify"
   */
  label: string;

  /**
   * OAuth authorization URL.
   *
   * @remarks
   * The platform fills two placeholders at flow time: `{shop}` (from the
   * instance's `shopDomain` config, for per-merchant hosts) and `{client_id}`
   * (the resolved OAuth client id, for providers that put the app id in the
   * path).
   *
   * @example "https://accounts.shopify.com/oauth/authorize"
   * @example "https://www.example.com/apps/{client_id}/authorize"
   */
  authorizationUrl: string;

  /**
   * OAuth token URL.
   *
   * @example "https://accounts.shopify.com/oauth/token"
   */
  tokenUrl: string;

  /**
   * OAuth scopes (optional).
   *
   * @example ["read_orders", "write_products"]
   */
  scopes?: string[];

  /**
   * Reference to config field holding OAuth client ID.
   *
   * @remarks
   * Create using `config.field('clientId')` in onInitialize.
   */
  clientId: ConfigFieldReference;

  /**
   * Reference to config field holding OAuth client secret.
   *
   * @remarks
   * Create using `config.field('clientSecret')` in onInitialize.
   */
  clientSecret: ConfigFieldReference;

  /**
   * Extra static query parameters to append to the authorization URL (optional).
   *
   * @remarks
   * Merged into the authorize URL by the platform. Reserved security parameters
   * (client_id, redirect_uri, response_type, state, scope, optional_scope,
   * code_challenge, code_challenge_method) cannot be overridden and are skipped.
   *
   * @example { config_id: "123456789" }
   */
  authorizationParams?: Record<string, string>;

  /**
   * Delimiter used to join `scopes` in the authorization URL (optional).
   *
   * @remarks
   * Defaults to a space (the OAuth 2.0 standard). Some providers require a
   * comma instead — e.g. Instagram Business Login.
   *
   * @example ","
   */
  scopeSeparator?: string;

  /**
   * Optional one-time token transform run by the platform immediately after the
   * authorization-code exchange (e.g. swap a short-lived token for a long-lived
   * one). Performed server-side because it may need the client secret. Instagram
   * Business Login uses this for `ig_exchange_token`.
   */
  tokenExchange?: OAuthTokenOp;

  /**
   * Optional custom token-refresh strategy. When set, the platform's automatic
   * OAuth refresh uses this instead of the standard `refresh_token` grant —
   * required by providers that don't issue a refresh_token (e.g. Instagram's
   * `ig_refresh_token`, which re-issues using the access token itself).
   */
  tokenRefresh?: OAuthTokenOp;

  /**
   * How the authorization code is obtained (optional, defaults to `"redirect"`).
   *
   * @remarks
   * - `"redirect"`: the platform builds the authorize URL and the dashboard's
   *   OAuth card redirects the user (standard flow).
   * - `"client"`: the plugin's own settings UI obtains the code (e.g. Meta
   *   Embedded Signup via the FB JS SDK popup) and posts it to
   *   `plugins.oauth.completeWithCode`. The platform's redirect initiate is
   *   disabled and the OAuth card hides its Connect/Reconnect buttons.
   */
  connectFlow?: "redirect" | "client";

  /**
   * Name of the authorize-URL query parameter carrying the client id
   * (optional, defaults to `"client_id"`). Token requests always send
   * `client_id`.
   *
   * @example "client_key"
   */
  clientIdParam?: string;

  /**
   * Send (and expect to be registered with the provider) the redirect URI with
   * a trailing slash, `…/oauth/callback/`, for providers that require one
   * (optional, defaults to `false`). The same value goes in the authorize URL
   * and in the code exchange.
   */
  redirectUriTrailingSlash?: boolean;

  /**
   * Name of the code-exchange field carrying the authorization code
   * (optional, defaults to `"code"`).
   *
   * @example "auth_code"
   */
  codeParam?: string;

  /**
   * Where the tokens are in the token endpoint's JSON response, for providers
   * that wrap it (optional; by default `access_token` etc. are read from the
   * top level). Applies to the code exchange and to the refresh.
   *
   * @example { dataPath: "data", errorCodePath: "code" }
   */
  tokenResponse?: OAuthTokenResponseEnvelope;

  /**
   * Endpoint for the `refresh_token` grant when it is not `tokenUrl`
   * (optional, defaults to `tokenUrl`). Takes the same placeholders.
   */
  refreshTokenUrl?: string;

  /**
   * How the client credentials are sent to the token endpoint, on the code
   * exchange and on the refresh (optional, defaults to `"body"`).
   *
   * - `"body"`: `client_id` and `client_secret` fields in the request body.
   * - `"basic"`: an `Authorization: Basic base64(client_id:client_secret)`
   *   header, and neither field in the body.
   * - `{ type: "headers", idHeader, secretHeader }`: the client id and the
   *   client secret each in a header of that name, and neither field in the
   *   body.
   *
   * @example { type: "headers", idHeader: "X_CLIENT_ID", secretHeader: "X_CLIENT_SECRET" }
   */
  tokenEndpointAuth?: "body" | "basic" | OAuthTokenEndpointHeaderAuth;

  /**
   * Extra static headers sent with the code exchange and the refresh
   * (optional). `Authorization`, `Content-Type`, `Content-Length`, `Accept`,
   * `Host` and `Cookie` are set by the platform and cannot be declared.
   *
   * @example { "enable-jwt": "1" }
   */
  tokenRequestHeaders?: Record<string, string>;

  /**
   * Headers of the code exchange and the refresh whose value is a secret the
   * Hay server holds in an environment variable, e.g. an app-owner token the
   * provider wants beside the client credentials (optional). The value never
   * reaches the plugin: the platform reads it when it calls the token
   * endpoint.
   *
   * @remarks
   * - The variable must be listed in the plugin's manifest `env` array
   *   (`package.json` → `hay-plugin.env`), and the token endpoint's host in
   *   `hay-plugin.oauthHosts`; otherwise the connect fails without calling
   *   the provider. It also fails when the variable is not set.
   * - `Authorization` may be declared here (not with `tokenEndpointAuth:
   *   "basic"`, which sets it). `Content-Type`, `Content-Length`, `Accept`,
   *   `Host` and `Cookie` cannot.
   * - `prefix` is put before the value, e.g. `"Bearer "`.
   *
   * @example { Authorization: { env: "MY_PLUGIN_OWNER_TOKEN", prefix: "Bearer " } }
   */
  tokenRequestEnvHeaders?: Record<string, OAuthEnvHeader>;

  /**
   * Name of a callback query parameter in which the provider names the
   * accounts server that issued the code, for providers with one server per
   * region (optional). When the provider sends it, the code exchange and every
   * later refresh go to that origin, with the path of `tokenUrl` (or
   * `refreshTokenUrl`); when it does not, they go to the declared URLs.
   *
   * @remarks
   * The value must be a plain `https://host` origin whose host is listed in
   * the plugin's manifest `oauthHosts` (`package.json` →
   * `hay-plugin.oauthHosts`); anything else fails the connect. The origin is
   * stored with the connection. `tokenExchange` and `tokenRefresh` URLs are
   * not changed.
   *
   * @example "accounts-server"
   */
  tokenHostFromCallbackParam?: string;

  /**
   * Body encoding of the token-endpoint POSTs, i.e. the authorization-code
   * exchange and the `refresh_token` grant (optional, defaults to `"form"`,
   * `application/x-www-form-urlencoded` per OAuth 2.0). `"json"` sends the
   * same fields as `application/json`, for providers that document JSON.
   *
   * @remarks
   * Non-standard scalar fields of the token response (e.g. a provider account
   * or store id) are kept in the stored credentials under their provider name,
   * so `onConnected` and `ctx.config` can read them.
   */
  tokenRequestFormat?: "form" | "json";

  /**
   * `grant_type` sent when the authorization code is exchanged at `tokenUrl`
   * (optional, defaults to `"authorization_code"`).
   *
   * @remarks
   * For providers whose code exchange takes another grant type: the same
   * request (code, redirect URI, client id and secret), with this value as
   * `grant_type`. The response must still carry `access_token`. When it has no
   * `expires_in` and no `refresh_token` (a permanent key), the platform stores
   * the credential without an expiry and never refreshes it.
   *
   * Only the code exchange changes: a refresh still uses `refresh_token`, or
   * `tokenRefresh` when declared.
   *
   * @example "urn:ietf:params:oauth:grant-type:api-key"
   */
  codeGrantType?: string;

  /**
   * Application-only access with a signed client assertion (optional). When the
   * connection uses the platform's own app (client id from server env) and the
   * signing key is configured, the platform stops keeping the long-lived token
   * from the connect: it requests short-lived tokens from `tokenUrl` with
   * `grant_type=client_credentials` and a JWT signed by that key, and renews
   * them before they expire. With no key configured, or when the organization
   * uses its own app, the connection behaves as if this were not declared.
   *
   * Only core-shipped plugins may use it. A plugin that declares it must read
   * `accessToken` at call time, since it changes while the worker runs (see
   * `StdioMcpOptions.env`).
   */
  clientAssertion?: OAuthClientAssertionOptions;

  // Future: PKCE, redirect paths, etc.
}

/** Client credentials sent to the token endpoint as two named headers. */
export interface OAuthTokenEndpointHeaderAuth {
  type: "headers";
  /** Header carrying the client id. */
  idHeader: string;
  /** Header carrying the client secret. */
  secretHeader: string;
}

/** A token-request header whose value the Hay server reads from an environment variable. */
export interface OAuthEnvHeader {
  /** Server environment variable holding the value; must be in the manifest `env` array. */
  env: string;
  /** Text put before the value, e.g. `"Bearer "` (optional). */
  prefix?: string;
}

/**
 * Shape of a wrapped token response, e.g.
 * `{ code: 0, message: "OK", data: { access_token, refresh_token, … } }`.
 */
export interface OAuthTokenResponseEnvelope {
  /** Dot-path to the object holding `access_token`, `refresh_token`, `expires_in`, … */
  dataPath: string;

  /**
   * Dot-path to a status code. The response is a failure (whatever its HTTP
   * status) when the value there is anything other than `0`.
   */
  errorCodePath?: string;
}

/**
 * See {@link OAuth2AuthOptions.clientAssertion}.
 */
export interface OAuthClientAssertionOptions {
  /**
   * Server env var holding the private JWK (with `kid` and `alg` RS256 or
   * ES256) whose public half is registered with the provider. Must be listed in
   * the manifest's `env`. The value never reaches the plugin worker.
   */
  privateKeyEnv: string;

  /**
   * Extra fields for the authorization-code exchange while application access is
   * in use (e.g. `{ expiring: "1" }`). Standard OAuth fields cannot be set.
   */
  codeExchangeParams?: Record<string, string>;

  /**
   * How the platform checks that a token stored before application access was
   * enabled belongs to the account now configured: a GET to `url` (same
   * placeholders as `tokenUrl`) with the token in `header` must succeed.
   * Without it, existing connections move over only by reconnecting.
   */
  existingTokenCheck?: { url: string; header: string };
}

/**
 * A declarative token operation the platform executes as a single GET request:
 * `{url}?grant_type={grantType}&[client_secret=…&]{tokenParam}={accessToken}`.
 * The JSON response must include `access_token` (optionally `expires_in`,
 * `token_type`). Used for short→long exchange and non-standard refresh.
 */
export interface OAuthTokenOp {
  /** Endpoint to call. */
  url: string;
  /** Value for the `grant_type` query param. */
  grantType: string;
  /** Query-param name carrying the current access token (e.g. "access_token"). */
  tokenParam: string;
  /** Append the client secret as `client_secret` (needed by token exchange). */
  includeClientSecret?: boolean;
  /** Append the client id as `client_id` (core knows it; the plugin need not read it from its env). */
  includeClientId?: boolean;
}

/**
 * Auth registration API.
 *
 * Used in `onInitialize` to register supported authentication methods.
 *
 * @remarks
 * Plugins can register multiple auth methods (e.g., both API key and OAuth).
 * Users choose which method to use in the dashboard UI.
 *
 * @example
 * ```typescript
 * register.auth.apiKey({
 *   id: 'apiKey',
 *   label: 'API Key',
 *   configField: 'apiKey',
 * });
 *
 * register.auth.oauth2({
 *   id: 'oauth',
 *   label: 'OAuth 2.0',
 *   authorizationUrl: '...',
 *   tokenUrl: '...',
 *   clientId: config.field('clientId'),
 *   clientSecret: config.field('clientSecret'),
 * });
 * ```
 *
 * @see PLUGIN.md Section 5.2.4 (lines 422-449)
 */
export interface RegisterAuthAPI {
  /**
   * Register API key authentication method.
   *
   * @param options - API key auth configuration
   */
  apiKey(options: ApiKeyAuthOptions): void;

  /**
   * Register OAuth 2.0 authentication method.
   *
   * @param options - OAuth2 auth configuration
   */
  oauth2(options: OAuth2AuthOptions): void;

  // Future: custom(), jwt(), basic(), etc.
}

/**
 * Authentication state.
 *
 * Represents the resolved authentication for an organization.
 * Contains the selected auth method and credentials.
 *
 * @remarks
 * Retrieved via `auth.get()` in org runtime hooks.
 * The `methodId` corresponds to the `id` used when registering auth methods.
 *
 * **Credentials structure** depends on auth method:
 * - API Key: `{ apiKey: "sk_live_..." }`
 * - OAuth2: `{ accessToken: "...", refreshToken: "...", expiresAt: ... }`
 *
 * @example
 * ```typescript
 * const authState = ctx.auth.get();
 * if (!authState) {
 *   logger.warn('No auth configured');
 *   return;
 * }
 *
 * const { methodId, credentials } = authState;
 *
 * if (methodId === 'apiKey') {
 *   const apiKey = String(credentials.apiKey);
 *   // Use API key...
 * } else if (methodId === 'oauth') {
 *   const accessToken = String(credentials.accessToken);
 *   // Use OAuth token...
 * }
 * ```
 *
 * @see PLUGIN.md Section 5.3.3 (lines 505-521)
 */
export interface AuthState {
  /**
   * ID of the active auth method.
   *
   * @remarks
   * Corresponds to the `id` used when registering the auth method
   * (e.g., "apiKey", "oauth").
   */
  methodId: string;

  /**
   * Auth credentials.
   *
   * @remarks
   * Structure depends on the auth method:
   * - API Key: `{ apiKey: string }`
   * - OAuth2: `{ accessToken: string, refreshToken?: string, expiresAt?: number }`
   *
   * Use type assertions or runtime checks to access specific fields.
   */
  credentials: Record<string, unknown>;
}

/**
 * Auth runtime API.
 *
 * Used in org runtime hooks to access authentication state for the current organization.
 *
 * @remarks
 * **Constraint**: Only available in org runtime contexts (onStart, onValidateAuth, etc.).
 * NOT available in `onInitialize`.
 *
 * @see PLUGIN.md Section 5.3.3 (lines 505-521)
 */
export interface HayAuthRuntimeAPI {
  /**
   * Get resolved auth state for the current organization.
   *
   * Returns `null` if no auth is configured.
   *
   * @returns Auth state or null
   *
   * @example
   * ```typescript
   * const authState = ctx.auth.get();
   * if (!authState) {
   *   logger.warn('Plugin started without auth');
   *   return;
   * }
   *
   * const { methodId, credentials } = authState;
   * // Use credentials...
   * ```
   */
  get(): AuthState | null;
}
