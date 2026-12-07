/**
 * How a Pipedrive account is connected, and which host and credential the
 * tools use.
 *
 * - `oauth` (Hay.chat's Pipedrive app): the merchant clicks Connect. Core runs
 *   the OAuth flow, stores the tokens and refreshes them (access tokens last 60
 *   minutes, refresh tokens 60 days from last use). The token response carries
 *   `api_domain` (e.g. https://acme.pipedrive.com), the host every API call must
 *   go to; core keeps it in the connection's credentials.
 * - `token`: the merchant pastes their personal API token and company domain.
 *
 * @see https://pipedrive.readme.io/docs/marketplace-oauth-authorization
 * @see https://pipedrive.readme.io/docs/core-api-concepts-authentication
 */

export type AuthMode = "oauth" | "token";

interface ConfigReader {
  getOptional: <T = unknown>(key: string) => T | undefined;
}

interface AuthReader {
  get: () => { methodId: string; credentials: Record<string, unknown> } | null;
}

export type Connection =
  | { mode: "oauth"; baseUrl: string; accessToken: string }
  | { mode: "token"; baseUrl: string; apiToken: string };

/** Default when the merchant has not picked a mode: OAuth when this server has the app. */
export function defaultAuthMode(env: NodeJS.ProcessEnv = process.env): AuthMode {
  return env.PIPEDRIVE_CLIENT_ID?.trim() ? "oauth" : "token";
}

export function getAuthMode(config: ConfigReader, env: NodeJS.ProcessEnv = process.env): AuthMode {
  const mode = config.getOptional<string>("authMode");
  if (mode === "oauth" || mode === "token") return mode;
  return defaultAuthMode(env);
}

const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

/**
 * `https://<company>.pipedrive.com` from whatever the merchant or the token
 * response gave: "acme", "acme.pipedrive.com", "https://acme.pipedrive.com/",
 * even a pasted API URL. Null for anything that is not a pipedrive.com
 * subdomain (the egress rules allow nothing else).
 */
export function apiBaseUrl(raw: unknown): string | null {
  const value = text(raw).toLowerCase();
  if (!value) return null;
  const withHost = /^[a-z0-9-]+$/.test(value) ? `${value}.pipedrive.com` : value;
  let url: URL;
  try {
    url = new URL(/^https?:\/\//.test(withHost) ? withHost : `https://${withHost}`);
  } catch {
    return null;
  }
  if (url.username || url.password || url.port) return null;
  if (!/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.pipedrive\.com$/.test(url.hostname)) return null;
  return `https://${url.hostname}`;
}

/** A credential without the "Bearer " prefix people sometimes copy with it. */
function secret(value: unknown): string {
  return text(value).replace(/^Bearer\s+/i, "");
}

/**
 * The connection the tools use, or a sentence saying what is missing. OAuth
 * credentials are read from the connected account first and from the config
 * map second (core merges them into both).
 */
export function readConnection(
  config: ConfigReader,
  auth: AuthReader,
  env: NodeJS.ProcessEnv = process.env,
): Connection | { missing: string } {
  const mode = getAuthMode(config, env);
  if (mode === "oauth") {
    const credentials = auth.get()?.credentials ?? {};
    const accessToken = secret(credentials.accessToken ?? config.getOptional("accessToken"));
    if (!accessToken) {
      return { missing: "Pipedrive is not connected yet. Click Connect in the plugin settings." };
    }
    const baseUrl = apiBaseUrl(credentials.api_domain ?? config.getOptional("api_domain"));
    if (!baseUrl) {
      return {
        missing: "The Pipedrive connection did not report a company domain. Connect again.",
      };
    }
    return { mode, baseUrl, accessToken };
  }

  const apiToken = secret(config.getOptional("apiToken"));
  if (!apiToken) return { missing: "The Pipedrive API token is required." };
  const baseUrl = apiBaseUrl(config.getOptional("companyDomain"));
  if (!baseUrl) {
    return {
      missing:
        "The company domain is required: the part before .pipedrive.com in your Pipedrive " +
        "address (for example acme for acme.pipedrive.com).",
    };
  }
  return { mode, baseUrl, apiToken };
}

/** Request headers for a connection. */
export function authHeaders(connection: Connection): Record<string, string> {
  return connection.mode === "oauth"
    ? { Authorization: `Bearer ${connection.accessToken}` }
    : { "x-api-token": connection.apiToken };
}
