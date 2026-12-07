/**
 * How a Gorgias account is connected, and the Authorization header that follows.
 *
 * - `oauth` (Hay.chat's public Gorgias app): the merchant clicks Connect. Core runs
 *   the flow on https://{subdomain}.gorgias.com/oauth/*, stores the tokens and
 *   refreshes them (access tokens last 24 hours, refresh tokens do not expire).
 * - `apiKey` (private use): the merchant pastes the email of a Gorgias user and an
 *   API key from Settings → REST API. Sent as HTTP Basic (email:key).
 *
 * @see https://developers.gorgias.com/docs/oauth2-authentication-for-creating-apps-with-gorgias
 * @see https://developers.gorgias.com/docs/access-tokens-api-keys
 */

export type AuthMode = "oauth" | "apiKey";

interface ConfigReader {
  getOptional: <T = unknown>(key: string) => T | undefined;
}

interface AuthReader {
  get: () => { credentials: Record<string, unknown> } | null;
}

export interface GorgiasConnection {
  mode: AuthMode;
  /** The account subdomain: "acme" for acme.gorgias.com. */
  subdomain: string;
  /** Full Authorization header value. */
  authorization: string;
}

const SUBDOMAIN = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/** Default when the merchant has not picked a mode: OAuth when this server has the Gorgias app. */
export function defaultAuthMode(env: NodeJS.ProcessEnv = process.env): AuthMode {
  return env.GORGIAS_CLIENT_ID?.trim() ? "oauth" : "apiKey";
}

export function getAuthMode(config: ConfigReader, env: NodeJS.ProcessEnv = process.env): AuthMode {
  const mode = config.getOptional<string>("authMode");
  if (mode === "oauth" || mode === "apiKey") return mode;
  return defaultAuthMode(env);
}

/**
 * The account subdomain from what the merchant typed: "acme", "acme.gorgias.com"
 * or "https://acme.gorgias.com/app" all give "acme". Anything else is null.
 */
export function normalizeSubdomain(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const host = value
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/[/?#].*$/, "")
    .replace(/\.gorgias\.com$/, "");
  return SUBDOMAIN.test(host) ? host : null;
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** The OAuth access token, when the account is connected. */
export function readAccessToken(config: ConfigReader, auth: AuthReader): string {
  const fromAuth = text(auth.get()?.credentials?.accessToken);
  return fromAuth || text(config.getOptional<string>("accessToken"));
}

/**
 * Everything needed to call the account, or why it cannot be called yet. The
 * reason is written for the merchant (it ends up in logs and validation errors).
 */
export function readConnection(
  config: ConfigReader,
  auth: AuthReader,
  env: NodeJS.ProcessEnv = process.env,
): { ok: true; connection: GorgiasConnection } | { ok: false; reason: string } {
  const mode = getAuthMode(config, env);
  const subdomain = normalizeSubdomain(config.getOptional<string>("shopDomain"));
  if (!subdomain) {
    return { ok: false, reason: "Enter your Gorgias subdomain (acme for acme.gorgias.com)." };
  }

  if (mode === "oauth") {
    const token = readAccessToken(config, auth);
    if (!token) return { ok: false, reason: "Gorgias is not connected yet. Click Connect." };
    return { ok: true, connection: { mode, subdomain, authorization: `Bearer ${token}` } };
  }

  const email = text(config.getOptional<string>("email"));
  const apiKey = text(config.getOptional<string>("apiKey"));
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return {
      ok: false,
      reason: "Enter the email address of the Gorgias user the API key belongs to.",
    };
  }
  if (!apiKey) return { ok: false, reason: "Enter your Gorgias API key." };
  const basic = Buffer.from(`${email}:${apiKey}`).toString("base64");
  return { ok: true, connection: { mode, subdomain, authorization: `Basic ${basic}` } };
}

export function apiBaseUrl(subdomain: string): string {
  return `https://${subdomain}.gorgias.com`;
}
