/**
 * How a Help Scout account is connected, and the connection test both modes share.
 *
 * - `oauth` (Hay.chat's Help Scout app, Authorization Code flow): the merchant
 *   clicks Connect and approves Hay.chat. Core runs the flow, stores the tokens,
 *   refreshes them (access tokens last 2 days) and merges `accessToken` into the
 *   config.
 * - `app`: the merchant creates their own app in Help Scout (Your Profile → My
 *   Apps) and pastes its App ID and App Secret. The MCP server mints its own
 *   tokens with the Client Credentials flow and acts as the app's creator.
 *
 * @see https://developer.helpscout.com/mailbox-api/overview/authentication/
 */

export type AuthMode = "oauth" | "app";

export const API_BASE_URL = "https://api.helpscout.net";
export const TOKEN_URL = `${API_BASE_URL}/v2/oauth2/token`;
export const AUTHORIZATION_URL =
  "https://secure.helpscout.net/authentication/authorizeClientApplication";
export const DOCS_API_BASE_URL = "https://docsapi.helpscout.net";

const TIMEOUT_MS = 15000;

interface ConfigReader {
  getOptional: <T = unknown>(key: string) => T | undefined;
}

/** Default when the merchant has not picked a mode: OAuth when this server has the app. */
export function defaultAuthMode(env: NodeJS.ProcessEnv = process.env): AuthMode {
  return env.HELPSCOUT_CLIENT_ID?.trim() ? "oauth" : "app";
}

export function getAuthMode(config: ConfigReader, env: NodeJS.ProcessEnv = process.env): AuthMode {
  const mode = config.getOptional<string>("authMode");
  if (mode === "oauth" || mode === "app") return mode;
  return defaultAuthMode(env);
}

/** A config value as a trimmed string ("" when unset). */
export function readString(config: ConfigReader, key: string): string {
  const value = config.getOptional<unknown>(key);
  if (typeof value === "number") return String(value);
  return typeof value === "string" ? value.trim() : "";
}

/** The OAuth access token, without the "Bearer " prefix. */
export function readAccessToken(config: ConfigReader): string {
  return readString(config, "accessToken").replace(/^Bearer\s+/i, "");
}

/**
 * Exchange the merchant's App ID and Secret for a token (Client Credentials).
 * Throws a message the merchant can act on.
 */
export async function mintAppToken(
  appId: string,
  appSecret: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  let response: Response;
  try {
    response = await fetchImpl(TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        client_id: appId,
        client_secret: appSecret,
      }).toString(),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    throw new Error(`Could not reach Help Scout: ${errorMessage(error)}`);
  }
  if (response.status === 400 || response.status === 401) {
    throw new Error(
      "Help Scout rejected the App ID or App Secret. Copy both again from Help Scout " +
        "(Your Profile → My Apps).",
    );
  }
  if (!response.ok) {
    throw new Error(`Help Scout answered with status ${response.status}. Try again later.`);
  }
  const body = (await response.json()) as { access_token?: unknown };
  if (typeof body.access_token !== "string" || !body.access_token) {
    throw new Error("Help Scout returned no access token. Try again later.");
  }
  return body.access_token;
}

/**
 * List the inboxes the token can use: the call every hand-off makes first, so a
 * connection that passes can also create conversations. Returns the inbox count.
 */
export async function checkInboxAccess(
  token: string,
  mode: AuthMode,
  fetchImpl: typeof fetch = fetch,
): Promise<number> {
  let response: Response;
  try {
    response = await fetchImpl(`${API_BASE_URL}/v2/mailboxes`, {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    throw new Error(`Could not reach Help Scout: ${errorMessage(error)}`);
  }
  if (response.status === 401) {
    throw new Error(
      mode === "oauth"
        ? "Help Scout rejected the connection. Connect again."
        : "Help Scout rejected the app's token. Check that the user who created the app is " +
            "still an active Help Scout user.",
    );
  }
  if (response.status === 403) {
    throw new Error(
      "The Help Scout user is not allowed to use the API (the Account Owner can turn API " +
        "access on for their role).",
    );
  }
  if (!response.ok) {
    throw new Error(`Help Scout answered with status ${response.status}. Try again later.`);
  }
  const body = (await response.json()) as { _embedded?: { mailboxes?: unknown[] } };
  const count = body._embedded?.mailboxes?.length ?? 0;
  if (count === 0) {
    throw new Error(
      "The connected Help Scout user cannot access any inbox. Give them access to the inbox " +
        "Hay.chat should hand conversations to.",
    );
  }
  return count;
}

/** Check a Docs API key (Basic auth: the key as username, any password). */
export async function checkDocsKey(apiKey: string, fetchImpl: typeof fetch = fetch): Promise<void> {
  let response: Response;
  try {
    response = await fetchImpl(`${DOCS_API_BASE_URL}/v1/collections`, {
      headers: {
        Authorization: `Basic ${Buffer.from(`${apiKey}:X`).toString("base64")}`,
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    throw new Error(`Could not reach Help Scout Docs: ${errorMessage(error)}`);
  }
  if (response.status === 401 || response.status === 403) {
    throw new Error(
      "Help Scout rejected the Docs API key. Copy it again from Help Scout (Your Profile → " +
        "Security and Access → Docs API), or leave the field empty to turn Docs search off.",
    );
  }
  if (!response.ok) {
    throw new Error(`Help Scout Docs answered with status ${response.status}. Try again later.`);
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
