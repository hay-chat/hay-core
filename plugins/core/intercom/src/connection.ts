/**
 * How an Intercom workspace is connected, and where its token and API host come from.
 *
 * - `oauth` (Hay.chat's public Intercom app): the merchant clicks Connect. Core
 *   runs the flow (authorize at app.intercom.com/oauth, exchange at
 *   api.intercom.io/auth/eagle/token) and stores the token. Intercom issues no
 *   refresh token; the token lasts until the app is uninstalled or revoked.
 * - `token`: the merchant pastes the access token of a private app they created
 *   in their own Intercom Developer Hub (Configure → Authentication).
 *
 * @see https://developers.intercom.com/docs/build-an-integration/learn-more/authentication/setting-up-oauth
 */

export type AuthMode = "oauth" | "token";
export type Region = "us" | "eu" | "au";

/** Regional REST API hosts (API reference, "Servers"). */
export const API_HOSTS: Record<Region, string> = {
  us: "api.intercom.io",
  eu: "api.eu.intercom.io",
  au: "api.au.intercom.io",
};

/** Latest version in Intercom's published OpenAPI descriptions; the MCP client sends the same. */
export const API_VERSION = "2.18";

interface ConfigReader {
  getOptional: <T = unknown>(key: string) => T | undefined;
}

interface AuthReader {
  get: () => { methodId: string; credentials: Record<string, unknown> } | null;
}

export function getAuthMode(config: ConfigReader): AuthMode {
  return config.getOptional<string>("authMode") === "token" ? "token" : "oauth";
}

export function getRegion(config: ConfigReader): Region {
  const region = String(config.getOptional<string>("region") ?? "")
    .trim()
    .toLowerCase();
  return region === "eu" || region === "au" ? region : "us";
}

export function apiBaseUrl(region: Region): string {
  return `https://${API_HOSTS[region]}`;
}

function clean(value: unknown): string {
  return typeof value === "string" ? value.trim().replace(/^Bearer\s+/i, "") : "";
}

/**
 * The token to call Intercom with: the connected account's credentials (OAuth
 * access token, or the API key method's value), else the pasted access token.
 */
export function readAccessToken(config: ConfigReader, auth?: AuthReader): string {
  const credentials = auth?.get()?.credentials ?? {};
  return (
    clean(credentials.accessToken) ||
    clean(credentials.apiKey) ||
    clean(config.getOptional("accessToken"))
  );
}
