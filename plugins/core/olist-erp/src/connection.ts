/**
 * Olist ERP (formerly Tiny ERP) connection: OAuth2 endpoints and the
 * connection test.
 *
 * API v3 only accepts OAuth2 (https://api-docs.erp.olist.com/documentacao/comecando/autenticacao).
 * Apps are private: each merchant creates one in their own ERP account
 * (Configurações → Aplicativos), which gives a client id and secret, and sets
 * Hay.chat's redirect URL there. Access tokens last 4 hours, refresh tokens 1 day;
 * core's refresh job renews them before they expire. The legacy v2 token API
 * gets no updates any more and is not used.
 */

export const API_BASE_URL = "https://api.tiny.com.br/public-api/v3";
const ACCOUNTS_URL = "https://accounts.tiny.com.br/realms/tiny/protocol/openid-connect";
export const AUTHORIZATION_URL = `${ACCOUNTS_URL}/auth`;
export const TOKEN_URL = `${ACCOUNTS_URL}/token`;
/** The docs' authorize example asks for `openid`; module permissions are set on the app. */
export const OAUTH_SCOPES = ["openid"];

const VALIDATE_TIMEOUT_MS = 15000;

/**
 * Check a token against GET /info (company account details), the lightest
 * call every app can make. Returns the company name, or throws a message the
 * merchant can act on.
 */
export async function checkConnection(
  accessToken: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string | null> {
  let response: Response;
  try {
    response = await fetchImpl(`${API_BASE_URL}/info`, {
      headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
      signal: AbortSignal.timeout(VALIDATE_TIMEOUT_MS),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Could not reach Olist ERP: ${message}`);
  }

  if (response.ok) {
    const body = (await response.json().catch(() => null)) as {
      fantasia?: string;
      razaoSocial?: string;
    } | null;
    return body?.fantasia || body?.razaoSocial || null;
  }
  if (response.status === 401) {
    throw new Error(
      "Olist ERP rejected the connection. Connect again; if it keeps failing, check that the " +
        "app's client ID and secret are current (regenerating them in Olist ERP invalidates the " +
        "old ones).",
    );
  }
  if (response.status === 403) {
    throw new Error(
      "Olist ERP did not allow this request. Your plan may not include API v3, or the app is " +
        "missing permissions. Check Configurações → Aplicativos in Olist ERP.",
    );
  }
  if (response.status === 429) {
    throw new Error("Olist ERP is limiting requests for this account. Try again in a minute.");
  }
  throw new Error(`Olist ERP answered with status ${response.status}. Try again later.`);
}
