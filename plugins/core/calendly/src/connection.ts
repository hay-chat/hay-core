/**
 * How a Calendly account is connected, and where its token comes from.
 *
 * - `oauth` (Hay.chat's Calendly OAuth app): the merchant clicks Connect. Core
 *   runs the authorization-code flow at auth.calendly.com, stores the tokens and
 *   refreshes them (Calendly access tokens last two hours).
 * - `token`: the merchant pastes a personal access token from Calendly
 *   (Integrations & apps → API and webhooks). Kept for servers without
 *   CALENDLY_CLIENT_ID and for self-hosters.
 *
 * Both are sent as `Authorization: Bearer <token>` to api.calendly.com.
 *
 * @see https://developer.calendly.com/getting-started
 * @see https://developer.calendly.com/scopes
 */

export type AuthMode = "oauth" | "token";

export const API_BASE_URL = "https://api.calendly.com";

/**
 * OAuth scopes the tools need (https://developer.calendly.com/scopes). A personal
 * access token created after Calendly introduced scopes needs the same ones.
 */
export const OAUTH_SCOPES = [
  "users:read",
  "event_types:read",
  "scheduled_events:read",
  "scheduled_events:write",
  "scheduling_links:write",
];

interface ConfigReader {
  getOptional: <T = unknown>(key: string) => T | undefined;
}

interface AuthReader {
  get: () => { methodId: string; credentials: Record<string, unknown> } | null;
}

/** Default when the merchant has not picked a mode: OAuth when this server has the app. */
export function defaultAuthMode(env: NodeJS.ProcessEnv = process.env): AuthMode {
  return env.CALENDLY_CLIENT_ID?.trim() ? "oauth" : "token";
}

export function getAuthMode(config: ConfigReader, env: NodeJS.ProcessEnv = process.env): AuthMode {
  const mode = config.getOptional<string>("authMode");
  if (mode === "oauth" || mode === "token") return mode;
  return defaultAuthMode(env);
}

function clean(value: unknown): string {
  return typeof value === "string" ? value.trim().replace(/^Bearer\s+/i, "") : "";
}

/**
 * The token to call Calendly with: the connected account's credentials (OAuth
 * access token, or the token method's value), else the pasted token.
 */
export function readAccessToken(config: ConfigReader, auth?: AuthReader): string {
  const credentials = auth?.get()?.credentials ?? {};
  return (
    clean(credentials.accessToken) ||
    clean(credentials.apiKey) ||
    clean(config.getOptional("accessToken"))
  );
}

/** A user-facing message for a failed GET /users/me, by HTTP status. */
export function validationError(status: number, mode: AuthMode): string {
  if (status === 401) {
    return mode === "oauth"
      ? "Calendly rejected the connection. Connect again."
      : "Calendly rejected the personal access token. Check that you copied the whole token " +
          "and that it has not been revoked, or create a new one.";
  }
  if (status === 403) {
    return (
      "The Calendly token is missing a permission. Create a personal access token with these " +
      `scopes: ${OAUTH_SCOPES.join(", ")}.`
    );
  }
  if (status === 429) return "Calendly is rate limiting requests. Try again in a minute.";
  return `Calendly answered with status ${status}. Try again later.`;
}
