/**
 * Bling API v3 connection facts shared by the entry (connection test) and its tests.
 *
 * Bling only offers OAuth 2.0 (authorization code) on API v3; there is no API key.
 * Access tokens last 6 hours (`expires_in: 21600`), refresh tokens 30 days. Core
 * runs the flow, stores the tokens and refreshes them; the worker reads the
 * current access token from `ctx.auth`.
 *
 * @see https://developer.bling.com.br/aplicativos (authorization code, token, refresh)
 * @see https://developer.bling.com.br/migracao-jwt (enable-jwt header)
 * @see https://developer.bling.com.br/limites (3 req/s, 120,000 req/day per account)
 */

export const API_BASE_URL = "https://api.bling.com.br/Api/v3";
export const AUTHORIZE_URL = "https://www.bling.com.br/Api/v3/oauth/authorize";
export const TOKEN_URL = "https://api.bling.com.br/Api/v3/oauth/token";

/**
 * Bling is migrating from opaque tokens to JWTs. A token is a JWT only when the
 * token request sent `enable-jwt: 1`, and Bling asks for the same header on
 * every API request.
 */
export const JWT_HEADER = { "enable-jwt": "1" } as const;

interface AuthReader {
  get: () => { credentials: Record<string, unknown> } | null;
}

/** The connected account's access token, without a copied "Bearer " prefix; "" when none. */
export function readAccessToken(auth: AuthReader): string {
  const value = auth.get()?.credentials?.accessToken;
  return typeof value === "string" ? value.trim().replace(/^Bearer\s+/i, "") : "";
}

/** A user-facing sentence for a failed connection test, by HTTP status. */
export function connectionError(status: number): string {
  if (status === 401) {
    return "Bling rejected the connection (it expired or the app was removed from your Bling account). Connect again.";
  }
  if (status === 403) {
    return (
      "The Hay.chat app is not allowed to read sales orders in this Bling account. Ask the " +
      "account administrator to approve the app with access to sales orders, then connect again."
    );
  }
  if (status === 429) {
    return "Bling is limiting requests for this account right now (3 per second). Try again in a minute.";
  }
  return `Bling answered with status ${status}. Try again later.`;
}
