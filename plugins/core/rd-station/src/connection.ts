/**
 * How the two RD Station products are connected, and the checks run on save.
 *
 * RD Station gives each product its own app, credentials and tokens ("as
 * credenciais de autenticação dão acesso a apenas um produto"), and a Hay plugin
 * holds one OAuth connection. So:
 *
 * - RD Station Marketing: OAuth2 through Hay.chat's RD Station Marketing app. Core
 *   runs the flow, stores the tokens and refreshes them (access tokens last 24 h,
 *   the refresh token does not expire).
 *   https://developers.rdstation.com/reference/autenticação
 * - RD Station CRM: the user token from the CRM (Perfil → Token da instância), sent
 *   as `?token=` to the CRM API v1. The CRM API v2 is OAuth-only with its own app;
 *   see the README for why it waits on multi-connection support.
 *   https://developers.rdstation.com/reference/crm-v1-introducao-e-requisitos
 *
 * Either product is optional; the plugin works with one or both.
 */

export const MARKETING_API_URL = "https://api.rd.services";
export const CRM_API_URL = "https://crm.rdstation.com/api/v1";
export const DEFAULT_CONVERSION_IDENTIFIER = "hay-chat";

const VALIDATE_TIMEOUT_MS = 15000;

interface ConfigReader {
  getOptional: <T = unknown>(key: string) => T | undefined;
}

interface AuthReader {
  get: () => { methodId: string; credentials: Record<string, unknown> } | null;
}

const clean = (value: unknown): string =>
  typeof value === "string" ? value.trim().replace(/^Bearer\s+/i, "") : "";

/** The RD Station Marketing access token of the connected account, or "". */
export function marketingToken(auth: AuthReader): string {
  return clean(auth.get()?.credentials?.accessToken);
}

/** The RD Station CRM user token, without spaces or a copied "Bearer " prefix. */
export function crmToken(config: ConfigReader): string {
  return clean(config.getOptional<string>("crmApiToken"));
}

/** The conversion name leads captured in the chat get in RD Station Marketing. */
export function conversionIdentifier(config: ConfigReader): string {
  return clean(config.getOptional<string>("conversionIdentifier")) || DEFAULT_CONVERSION_IDENTIFIER;
}

async function call(url: string, init: RequestInit, product: string): Promise<Response> {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(VALIDATE_TIMEOUT_MS) });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Could not reach ${product}: ${message}`);
  }
}

/**
 * Connection test for RD Station Marketing: list the account's contact fields,
 * a read every connected app may do (GET /platform/contacts/fields).
 */
export async function checkMarketing(token: string): Promise<void> {
  const response = await call(
    `${MARKETING_API_URL}/platform/contacts/fields`,
    { headers: { Authorization: `Bearer ${token}`, Accept: "application/json" } },
    "RD Station Marketing",
  );
  if (response.ok) return;
  if (response.status === 401) {
    throw new Error("RD Station Marketing rejected the connection. Connect again.");
  }
  if (response.status === 403) {
    throw new Error(
      "RD Station Marketing refused access for this account. Check that the user who connected " +
        "has access to contacts, then connect again.",
    );
  }
  throw new Error(`RD Station Marketing answered with status ${response.status}. Try again later.`);
}

/**
 * Connection test for RD Station CRM: GET /token/check answers with the user and
 * account the token belongs to. Returns the account name.
 */
export async function checkCrm(token: string): Promise<string | null> {
  const url = new URL(`${CRM_API_URL}/token/check`);
  url.searchParams.set("token", token);
  const response = await call(url.toString(), { headers: { Accept: "application/json" } }, "RD Station CRM");
  if (response.status === 401) {
    throw new Error(
      "RD Station CRM rejected the token. Copy it again from RD Station CRM (your profile → " +
        "Token da instância) and check it belongs to an active user.",
    );
  }
  if (!response.ok) {
    throw new Error(`RD Station CRM answered with status ${response.status}. Try again later.`);
  }
  const body = (await response.json().catch(() => null)) as { organization?: unknown } | null;
  return typeof body?.organization === "string" && body.organization ? body.organization : null;
}
