/**
 * Conta Azul connection: OAuth2 endpoints and the connection test.
 *
 * Current public API (2025 migration): https://api-v2.contaazul.com, OAuth 2.0
 * authorization code only. Access tokens last 1 hour; refresh tokens up to 2
 * years and rotate on every refresh (core stores the new one). The app gets a
 * single fixed scope string and administrator permission in the ERP.
 *
 * @see https://developers.contaazul.com/requestingcode (authorize URL, fixed scope)
 * @see https://developers.contaazul.com/changecode (token exchange, HTTP Basic client auth)
 * @see https://developers.contaazul.com/renewingaccesstoken (refresh, rotation)
 * @see https://developers.contaazul.com/commonmistakes (errors, 600 req/min, 10 req/s)
 */

export const API_BASE_URL = "https://api-v2.contaazul.com";
/** The login is a single-page app: the query goes after the hash, as in the docs' example. */
export const AUTHORIZATION_URL = "https://login.contaazul.com/#/oauth/authorize";
export const TOKEN_URL = "https://api-v2.contaazul.com/oauth/token";
/** Fixed by Conta Azul ("openid+profile+aws.cognito.signin.user.admin" in the docs). */
export const OAUTH_SCOPES = ["openid", "profile", "aws.cognito.signin.user.admin"];

const VALIDATE_TIMEOUT_MS = 15000;

interface AuthReader {
  get(): { credentials: Record<string, unknown> } | null;
}

/** The connected account's access token without a copied "Bearer " prefix, or null when none. */
export function readAccessToken(auth: AuthReader): string | null {
  const value = auth.get()?.credentials?.accessToken;
  if (typeof value !== "string") return null;
  const token = value.trim().replace(/^Bearer\s+/i, "");
  return token || null;
}

/** A user-facing sentence for a failed connection test, by HTTP status. */
export function connectionError(status: number): string {
  if (status === 401) {
    return "Conta Azul rejected the connection (it expired or the access was revoked). Connect again.";
  }
  if (status === 403) {
    return (
      "Conta Azul did not allow Hay.chat to read this company's data. Connect again with an " +
      "administrator user of the company."
    );
  }
  if (status === 429) {
    return "Conta Azul is limiting requests for this account right now. Try again in a minute.";
  }
  return `Conta Azul answered with status ${status}. Try again later.`;
}

/**
 * Check a token against GET /v1/pessoas/conta-conectada (the connected company),
 * which every connected app can read. Returns the company name, or throws a
 * message the merchant can act on.
 */
export async function checkConnection(
  accessToken: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string | null> {
  let response: Response;
  try {
    response = await fetchImpl(`${API_BASE_URL}/v1/pessoas/conta-conectada`, {
      headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
      signal: AbortSignal.timeout(VALIDATE_TIMEOUT_MS),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Could not reach Conta Azul: ${message}`);
  }
  if (!response.ok) throw new Error(connectionError(response.status));
  const body = (await response.json().catch(() => null)) as {
    nome_fantasia?: string;
    razao_social?: string;
  } | null;
  return body?.nome_fantasia || body?.razao_social || null;
}
