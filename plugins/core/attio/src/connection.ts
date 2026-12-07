/**
 * How an Attio workspace is connected, and what the bundled MCP server gets.
 *
 * - `oauth` (Hay.chat's Attio app): the merchant clicks Connect and a workspace
 *   admin approves the app. Core runs the authorization-code flow against
 *   app.attio.com and stores the access token. Attio issues workspace-level
 *   tokens by default; the token response documents no expiry or refresh token.
 * - `token`: the merchant pastes a workspace access token (an "API key")
 *   generated in Attio's developer settings.
 *
 * Both are sent as `Authorization: Bearer <token>` to https://api.attio.com.
 *
 * @see https://docs.attio.com/rest-api/guides/authentication
 * @see https://docs.attio.com/docs/oauth/authorize
 * @see https://docs.attio.com/docs/oauth/token
 */

export type AuthMode = "oauth" | "token";

export const ATTIO_API_BASE = "https://api.attio.com";

interface ConfigReader {
  getOptional: <T = unknown>(key: string) => T | undefined;
}

interface AuthReader {
  get: () => { methodId: string; credentials: Record<string, unknown> } | null;
}

export interface Connection {
  mode: AuthMode;
  accessToken: string;
}

/** Default when the merchant has not picked a mode: OAuth when this server has the app. */
export function defaultAuthMode(env: NodeJS.ProcessEnv = process.env): AuthMode {
  return env.ATTIO_CLIENT_ID?.trim() ? "oauth" : "token";
}

export function getAuthMode(config: ConfigReader, env: NodeJS.ProcessEnv = process.env): AuthMode {
  const mode = config.getOptional<string>("authMode");
  if (mode === "oauth" || mode === "token") return mode;
  return defaultAuthMode(env);
}

const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

/** A credential without the "Bearer " prefix people sometimes copy with it. */
function secret(value: unknown): string {
  return text(value).replace(/^Bearer\s+/i, "");
}

/**
 * The token the tools use, or a sentence saying what is missing. OAuth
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
      return { missing: "Attio is not connected yet. Click Connect in the plugin settings." };
    }
    return { mode, accessToken };
  }
  const accessToken = secret(config.getOptional("apiKey"));
  if (!accessToken) return { missing: "The Attio access token is required." };
  return { mode, accessToken };
}

/**
 * Environment for the stdio MCP server. Kept as a pure function of the
 * connection and config so the worker can recompute it whenever the token
 * changes (the SDK is gaining a function-valued `env` for stdio servers).
 */
export function mcpEnv(connection: Connection, config: ConfigReader): Record<string, string> {
  const env: Record<string, string> = { ATTIO_ACCESS_TOKEN: connection.accessToken };
  const owner = text(config.getOptional("dealOwnerEmail")).toLowerCase();
  if (owner) env.ATTIO_DEFAULT_OWNER_EMAIL = owner;
  const leadList = text(config.getOptional("leadList"));
  if (leadList) env.ATTIO_LEAD_LIST = leadList;
  return env;
}
