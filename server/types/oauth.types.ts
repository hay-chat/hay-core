import type { ConnectedAccount } from "./plugin-sdk.types";

/**
 * OAuth types and interfaces for plugin authentication
 *
 * OAuth tokens are stored in authState.credentials (automatically encrypted by TypeORM transformer)
 * The OAuthTokenData interface is used for token exchange with OAuth providers
 */

export interface OAuthTokenData {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
  expires_at?: number; // Unix timestamp
  token_type?: string;
  scope?: string;
  /** Non-standard scalar token-response fields (e.g. a provider store id), stringified. */
  extra?: Record<string, string>;
}

export interface OAuthState {
  pluginId: string;
  organizationId: string;
  userId: string;
  nonce: string;
  codeVerifier?: string; // For PKCE
  createdAt: number; // Unix timestamp
  /** Allowlisted external URL to send the user to after a successful callback. */
  returnTo?: string;
}

export interface OAuthManifestConfig {
  authorizationUrl: string;
  tokenUrl: string;
  scopes?: string[]; // Required scopes
  optionalScopes?: string[]; // Optional scopes (sent as 'optional_scope' parameter)
  pkce?: boolean;
  clientIdEnvVar?: string; // Defaults to {PLUGIN_ID}_OAUTH_CLIENT_ID
  clientSecretEnvVar?: string; // Defaults to {PLUGIN_ID}_OAUTH_CLIENT_SECRET (optional for CIMD)
  authorizationParams?: Record<string, string>; // Extra static query params merged into the authorize URL (reserved keys skipped)
  scopeSeparator?: string; // Delimiter used to join scopes in the authorize URL (defaults to a space)
  tokenExchange?: OAuthTokenOpConfig; // One-time post-callback token transform (e.g. short→long)
  tokenRefresh?: OAuthTokenOpConfig; // Custom refresh strategy (non-standard, e.g. Instagram)
  tokenRequestFormat?: "form" | "json"; // Code-exchange body encoding (defaults to form)
  codeGrantType?: string; // grant_type of the code exchange (defaults to authorization_code)
}

/** Declarative token op executed as a GET request; see OAuthTokenOpDescriptor. */
export interface OAuthTokenOpConfig {
  url: string;
  grantType: string;
  tokenParam: string;
  includeClientSecret?: boolean;
  /** Append the client id as `client_id`. */
  includeClientId?: boolean;
}

export interface OAuthConnectionStatus {
  connected: boolean;
  /** True when credentials exist but the access token's expiry has passed and
   * it could not be (or has not yet been) refreshed — the user must reconnect. */
  expired?: boolean;
  expiresAt?: number;
  connectedAt?: number;
  /** Connected external account, when the plugin reports one from onConnected. */
  account?: ConnectedAccount;
  error?: string;
}
