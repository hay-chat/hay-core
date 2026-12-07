/**
 * How a Mailchimp account is connected, where its token comes from, and which
 * data center serves it.
 *
 * - `oauth` (Hay.chat's Mailchimp app): the merchant clicks Connect. Core runs
 *   the authorization-code flow at login.mailchimp.com and stores the access
 *   token. Mailchimp tokens never expire and there is no refresh token; a token
 *   that stops working was revoked, and the merchant connects again.
 * - `apiKey`: the merchant pastes an API key ("<key>-us6"). Mailchimp
 *   discourages this for third-party apps (full account access, cannot be
 *   revoked for one app), so it is the fallback for servers without
 *   MAILCHIMP_CLIENT_ID and for self-hosters.
 *
 * Every Mailchimp account lives in one data center (`us6`), and the API is
 * served at `https://<dc>.api.mailchimp.com/3.0`. An API key carries it as its
 * suffix; for an OAuth token it comes from the metadata endpoint
 * (`GET https://login.mailchimp.com/oauth2/metadata`, `Authorization: OAuth <token>`),
 * which `onConnected` stores with the token as `dc`.
 *
 * Both credentials are sent as `Authorization: Bearer <token>`.
 *
 * @see https://mailchimp.com/developer/marketing/api-concepts/authentication/
 * @see https://mailchimp.com/developer/marketing/api-concepts/authentication/oauth-2/
 * @see https://mailchimp.com/developer/marketing/build/start-developing/set-up-an-oauth-app/
 */

export type AuthMode = "oauth" | "apiKey";

export const OAUTH_AUTHORIZE_URL = "https://login.mailchimp.com/oauth2/authorize";
export const OAUTH_TOKEN_URL = "https://login.mailchimp.com/oauth2/token";
export const OAUTH_METADATA_URL = "https://login.mailchimp.com/oauth2/metadata";

const DC_PATTERN = /^[a-z]{2,4}\d{1,3}$/;
const REQUEST_TIMEOUT_MS = 15000;

interface ConfigReader {
  getOptional: <T = unknown>(key: string) => T | undefined;
}

interface AuthReader {
  get: () => { methodId: string; credentials: Record<string, unknown> } | null;
}

/** Default when the merchant has not picked a mode: OAuth when this server has the app. */
export function defaultAuthMode(env: NodeJS.ProcessEnv = process.env): AuthMode {
  return env.MAILCHIMP_CLIENT_ID?.trim() ? "oauth" : "apiKey";
}

export function getAuthMode(config: ConfigReader, env: NodeJS.ProcessEnv = process.env): AuthMode {
  const mode = config.getOptional<string>("authMode");
  if (mode === "oauth" || mode === "apiKey") return mode;
  return defaultAuthMode(env);
}

function clean(value: unknown): string {
  return typeof value === "string" ? value.trim().replace(/^(Bearer|OAuth)\s+/i, "") : "";
}

/** A data center name ("us6"), or "" when the value is not one. */
export function cleanDc(value: unknown): string {
  const dc = typeof value === "string" ? value.trim().toLowerCase() : "";
  return DC_PATTERN.test(dc) ? dc : "";
}

/** The data center an API key belongs to: the part after its last dash ("abc123-us6" → "us6"). */
export function dcFromApiKey(apiKey: string): string {
  const dash = apiKey.lastIndexOf("-");
  return dash > 0 ? cleanDc(apiKey.slice(dash + 1)) : "";
}

export interface Connection {
  mode: AuthMode;
  token: string;
  /** Known data center; "" when an OAuth connection's must still be read from the metadata endpoint. */
  dc: string;
}

/**
 * The token to call Mailchimp with and its data center, as far as the stored
 * credentials know them: the connected account's OAuth token and the `dc`
 * onConnected saved, else an API key (from the auth state or the config field).
 */
export function readConnection(config: ConfigReader, auth?: AuthReader): Connection | null {
  const credentials = auth?.get()?.credentials ?? {};
  const oauthToken = clean(credentials.accessToken);
  if (oauthToken) return { mode: "oauth", token: oauthToken, dc: cleanDc(credentials.dc) };
  const apiKey = clean(credentials.apiKey) || clean(config.getOptional("apiKey"));
  if (apiKey) return { mode: "apiKey", token: apiKey, dc: dcFromApiKey(apiKey) };
  return null;
}

export interface Metadata {
  dc: string;
  accountName?: string;
}

/**
 * Read an OAuth token's data center (and account name) from Mailchimp's
 * metadata endpoint. Throws a user-facing Error when the token is refused or
 * the answer has no usable data center.
 */
export async function fetchMetadata(token: string): Promise<Metadata> {
  let response: Response;
  try {
    response = await fetch(OAUTH_METADATA_URL, {
      headers: { Authorization: `OAuth ${token}`, Accept: "application/json" },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Could not reach Mailchimp: ${message}`);
  }
  const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  // The endpoint answers 200 with { error: "invalid_token" } for a revoked token.
  if (!response.ok || !body || typeof body.error === "string") {
    throw new Error(validationError(response.ok ? 401 : response.status, "oauth"));
  }
  let dc = cleanDc(body.dc);
  if (!dc && typeof body.api_endpoint === "string") {
    try {
      dc = cleanDc(new URL(body.api_endpoint).hostname.split(".")[0]);
    } catch {
      dc = "";
    }
  }
  if (!dc)
    throw new Error("Mailchimp did not say which data center the account is in. Connect again.");
  const accountName =
    typeof body.accountname === "string" && body.accountname.trim()
      ? body.accountname.trim()
      : undefined;
  return { dc, accountName };
}

/** The data center for this connection: already known, or read from the metadata endpoint (OAuth). */
export async function resolveDc(connection: Connection): Promise<string> {
  if (connection.dc) return connection.dc;
  if (connection.mode === "apiKey") {
    throw new Error(
      "That does not look like a Mailchimp API key: it should end with your data center, like " +
        "-us6. Copy the whole key from Mailchimp.",
    );
  }
  return (await fetchMetadata(connection.token)).dc;
}

export function apiBaseUrl(dc: string): string {
  return `https://${dc}.api.mailchimp.com/3.0`;
}

/** A user-facing message for a failed connection check, by HTTP status. */
export function validationError(status: number, mode: AuthMode): string {
  if (status === 401) {
    return mode === "oauth"
      ? "Mailchimp rejected the connection (access may have been revoked). Connect again."
      : "Mailchimp rejected the API key. Check that you copied the whole key and that it has " +
          "not been deleted, or create a new one.";
  }
  if (status === 403) {
    return (
      "Mailchimp refused access. The Mailchimp user that connected needs the Manager or Admin " +
      "role, and an API key must not be from another account's data center."
    );
  }
  if (status === 429) return "Mailchimp is rate limiting requests. Try again in a minute.";
  return `Mailchimp answered with status ${status}. Try again later.`;
}
