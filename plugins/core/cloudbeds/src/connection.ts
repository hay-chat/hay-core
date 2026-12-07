/**
 * How a Cloudbeds property is connected, and which credential the tools use.
 *
 * - `oauth` (Hay.chat's Cloudbeds partner app): the hotel clicks Connect, or
 *   Connect App on Hay.chat's listing in the Cloudbeds Marketplace. Core runs
 *   the OAuth 2.0 flow, stores the tokens and refreshes the access token
 *   (8 hours; the refresh token lives 365 days from last use).
 *   https://developers.cloudbeds.com/docs/alternative-oauth-20-authentication-method
 * - `apiKey`: the hotel creates a property API key (`cbat_…`) under
 *   Account → Apps & Marketplace → API Credentials and pastes it.
 *   https://developers.cloudbeds.com/docs/quickstart-guide-api-authentication-for-property-level-users
 *
 * Both are sent as `Authorization: Bearer …`.
 */

export type AuthMode = "oauth" | "apiKey";

interface ConfigReader {
  getOptional: <T = unknown>(key: string) => T | undefined;
}

interface AuthReader {
  get: () => { methodId: string; credentials: Record<string, unknown> } | null;
}

export interface Connection {
  mode: AuthMode;
  token: string;
  /** Set when the merchant chose one property of an organisation-wide key. */
  propertyId?: string;
}

/** Default when the merchant has not picked a mode: OAuth when this server has the app. */
export function defaultAuthMode(env: NodeJS.ProcessEnv = process.env): AuthMode {
  return env.CLOUDBEDS_CLIENT_ID?.trim() ? "oauth" : "apiKey";
}

export function getAuthMode(config: ConfigReader, env: NodeJS.ProcessEnv = process.env): AuthMode {
  const mode = config.getOptional<string>("authMode");
  if (mode === "oauth" || mode === "apiKey") return mode;
  return defaultAuthMode(env);
}

const text = (value: unknown): string =>
  typeof value === "string" || typeof value === "number" ? String(value).trim() : "";

/** A credential without the "Bearer " prefix people sometimes copy with it. */
function secret(value: unknown): string {
  return text(value).replace(/^Bearer\s+/i, "");
}

/** The property id as digits, or undefined (Cloudbeds property ids are numeric). */
export function cleanPropertyId(value: unknown): string | undefined | null {
  const id = text(value);
  if (!id) return undefined;
  return /^\d+$/.test(id) ? id : null;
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
  const propertyId = cleanPropertyId(config.getOptional("propertyId"));
  if (propertyId === null) {
    return {
      missing: "The Property ID is the number Cloudbeds shows for your property, e.g. 200123.",
    };
  }
  if (mode === "oauth") {
    const credentials = auth.get()?.credentials ?? {};
    const token = secret(credentials.accessToken ?? config.getOptional("accessToken"));
    if (!token) {
      return { missing: "Cloudbeds is not connected yet. Click Connect in the plugin settings." };
    }
    return { mode, token, propertyId };
  }
  const token = secret(config.getOptional("apiKey"));
  if (!token) return { missing: "The Cloudbeds API key is required." };
  return { mode, token, propertyId };
}
