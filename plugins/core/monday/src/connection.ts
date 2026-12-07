/**
 * How a monday.com account is connected, and which credential the tools use.
 *
 * - `oauth` (Hay.chat's monday.com app): the merchant clicks Connect. Core runs
 *   the OAuth 2.1 flow (PKCE S256, which monday requires), stores the tokens and
 *   refreshes them: access tokens expire (`expires_in`) and refresh tokens rotate
 *   on every use. Sent as `Authorization: Bearer <token>`.
 * - `token`: the merchant pastes a personal API token (profile picture →
 *   Developers → API token). Sent as `Authorization: <token>`, no prefix.
 *
 * @see https://developer.monday.com/apps/docs/oauth-2-1
 * @see https://developer.monday.com/api-reference/docs/authentication
 */

export type AuthMode = "oauth" | "token";

interface ConfigReader {
  getOptional: <T = unknown>(key: string) => T | undefined;
}

interface AuthReader {
  get: () => { methodId: string; credentials: Record<string, unknown> } | null;
}

export type Connection = { mode: "oauth"; accessToken: string } | { mode: "token"; apiToken: string };

/** Default when the merchant has not picked a mode: OAuth when this server has the app. */
export function defaultAuthMode(env: NodeJS.ProcessEnv = process.env): AuthMode {
  return env.MONDAY_CLIENT_ID?.trim() ? "oauth" : "token";
}

export function getAuthMode(config: ConfigReader, env: NodeJS.ProcessEnv = process.env): AuthMode {
  const mode = config.getOptional<string>("authMode");
  if (mode === "oauth" || mode === "token") return mode;
  return defaultAuthMode(env);
}

/** A credential without the "Bearer " prefix people sometimes copy with it. */
function secret(value: unknown): string {
  return (typeof value === "string" ? value.trim() : "").replace(/^Bearer\s+/i, "");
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
  if (getAuthMode(config, env) === "oauth") {
    const credentials = auth.get()?.credentials ?? {};
    const accessToken = secret(credentials.accessToken ?? config.getOptional("accessToken"));
    if (!accessToken) {
      return { missing: "monday.com is not connected yet. Click Connect in the plugin settings." };
    }
    return { mode: "oauth", accessToken };
  }
  const apiToken = secret(config.getOptional("apiToken"));
  if (!apiToken) return { missing: "The monday.com API token is required." };
  return { mode: "token", apiToken };
}

/** The `Authorization` header value for a connection. */
export function authorizationHeader(connection: Connection): string {
  return connection.mode === "oauth" ? `Bearer ${connection.accessToken}` : connection.apiToken;
}

/** Same entry format as mcp/lib/boards.js parseBoardRef (kept in step by hand; the MCP server is CommonJS). */
export function parseBoardRefs(raw: string): Array<{ id?: string; name?: string; raw: string }> {
  return raw
    .split(/[\n;,]+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .map((entry) => {
      const fromUrl = entry.match(/\/boards\/(\d+)/);
      if (fromUrl) return { id: fromUrl[1], raw: entry };
      if (/^\d+$/.test(entry)) return { id: entry, raw: entry };
      return { name: entry, raw: entry };
    });
}
