/**
 * How the plugin connects to Drip, and the check run on save.
 *
 * Drip's REST API (https://developer.drip.com/#authentication) takes the user's
 * personal API token as the username of HTTP Basic auth with an empty password,
 * and every subscriber endpoint is scoped to an account: /v2/:account_id/…
 * So the merchant gives two things: the API token (User Settings → API Token)
 * and the account ID (the number in their Drip dashboard URL).
 *
 * OAuth2 (public integrations: https://www.getdrip.com/oauth/authorize, tokens
 * do not expire) is a documented follow-up; see the README.
 */

export const API_URL = "https://api.getdrip.com/v2";
export const DEFAULT_LEAD_EVENT = "Lead captured in chat";
/** Drip asks clients to send a User-Agent naming the integration; kept neutral on purpose. */
export const USER_AGENT = "drip-support-integration/1.0";

const VALIDATE_TIMEOUT_MS = 15000;

interface ConfigReader {
  getOptional: <T = unknown>(key: string) => T | undefined;
}

/** The API token, without spaces or a copied "Basic "/"Bearer " prefix or trailing colon. */
export function apiToken(config: ConfigReader): string {
  const raw = config.getOptional<string>("apiToken");
  return typeof raw === "string"
    ? raw
        .trim()
        .replace(/^(Basic|Bearer)\s+/i, "")
        .replace(/:$/, "")
    : "";
}

/**
 * The numeric account ID from what the merchant pasted: the number itself or a
 * Drip dashboard URL such as https://www.getdrip.com/9999999/dashboard. "" when
 * there is none.
 */
export function accountId(config: ConfigReader): string {
  const raw = config.getOptional<string | number>("accountId");
  const text = raw === undefined || raw === null ? "" : String(raw).trim();
  if (/^\d+$/.test(text)) return text;
  const match = text.match(/getdrip\.com\/(\d+)/i) || text.match(/^\D*(\d{5,})\D*$/);
  return match ? match[1] : "";
}

/** Basic auth header for a Drip API token (token as username, empty password). */
export function basicAuth(token: string): string {
  return `Basic ${Buffer.from(`${token}:`).toString("base64")}`;
}

/**
 * Connection test: GET /v2/accounts/:account_id answers only when the token is
 * valid and the token's user can reach that account. Returns the account name.
 * https://developer.drip.com/#fetch-an-account
 */
export async function checkAccount(token: string, account: string): Promise<string | null> {
  if (!token) throw new Error("Enter your Drip API token (Drip → User Settings → API Token).");
  if (!account) {
    throw new Error(
      "Enter your Drip account ID: the number after getdrip.com/ in your Drip dashboard address.",
    );
  }
  let response: Response;
  try {
    response = await fetch(`${API_URL}/accounts/${encodeURIComponent(account)}`, {
      headers: {
        Authorization: basicAuth(token),
        Accept: "application/json",
        "User-Agent": USER_AGENT,
      },
      signal: AbortSignal.timeout(VALIDATE_TIMEOUT_MS),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Could not reach Drip: ${message}`);
  }
  if (response.status === 401) {
    throw new Error(
      "Drip rejected the API token. Copy it again from Drip → User Settings → API Token.",
    );
  }
  if (response.status === 403 || response.status === 404) {
    throw new Error(
      `The API token cannot open Drip account ${account}. Check the account ID (the number after ` +
        "getdrip.com/ in your dashboard address) and that the token's user belongs to that account.",
    );
  }
  if (!response.ok) {
    throw new Error(`Drip answered with status ${response.status}. Try again later.`);
  }
  const body = (await response.json().catch(() => null)) as {
    accounts?: Array<{ name?: unknown }>;
  } | null;
  const name = body?.accounts?.[0]?.name;
  return typeof name === "string" && name ? name : null;
}
