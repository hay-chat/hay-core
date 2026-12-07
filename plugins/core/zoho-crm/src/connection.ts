/**
 * Zoho CRM connection: OAuth2 endpoints, scopes, the data-center API domains,
 * and the connection test.
 *
 * Zoho runs separate data centers (US, EU, IN, AU, JP, CA, SA, CN). The token
 * response carries `api_domain` (e.g. https://www.zohoapis.eu), the host every
 * API call for that account must go to; core keeps it in the connection's
 * credentials, and the plugin accepts only the known Zoho API hosts below.
 *
 * Authorization starts at accounts.zoho.com, which sends users of other data
 * centers on to their own accounts server (with Multi-DC enabled on the client)
 * and names that server on the callback (`accounts-server`). Core exchanges the
 * code and refreshes the token there, on the token URL's path.
 *
 * @see https://www.zoho.com/crm/developer/docs/api/v8/auth-request.html
 * @see https://www.zoho.com/crm/developer/docs/api/v8/access-refresh.html
 * @see https://www.zoho.com/crm/developer/docs/api/v8/multi-dc.html
 * @see https://www.zoho.com/crm/developer/docs/api/v8/scopes.html
 */

export const ACCOUNTS_URL = "https://accounts.zoho.com";
export const AUTHORIZATION_URL = `${ACCOUNTS_URL}/oauth/v2/auth`;
export const TOKEN_URL = `${ACCOUNTS_URL}/oauth/v2/token`;
/** Callback query parameter carrying the account's accounts server (Multi-DC). */
export const ACCOUNTS_SERVER_CALLBACK_PARAM = "accounts-server";

/**
 * What the tools need, and nothing more: read and search customers, create and
 * update leads, contacts and deals, create accounts (a contact's company),
 * notes and tasks, read the Deals stage list and the org's time zone.
 */
export const OAUTH_SCOPES = [
  "ZohoCRM.modules.leads.READ",
  "ZohoCRM.modules.leads.CREATE",
  "ZohoCRM.modules.leads.UPDATE",
  "ZohoCRM.modules.contacts.READ",
  "ZohoCRM.modules.contacts.UPDATE",
  "ZohoCRM.modules.accounts.READ",
  "ZohoCRM.modules.accounts.CREATE",
  "ZohoCRM.modules.deals.READ",
  "ZohoCRM.modules.deals.CREATE",
  "ZohoCRM.modules.deals.UPDATE",
  "ZohoCRM.modules.notes.READ",
  "ZohoCRM.modules.notes.CREATE",
  "ZohoCRM.modules.tasks.CREATE",
  "ZohoCRM.settings.fields.READ",
  "ZohoCRM.org.READ",
  "ZohoSearch.securesearch.READ",
];

/** API hosts of Zoho's data centers (also the manifest's network.egress). */
export const API_HOSTS = [
  "www.zohoapis.com",
  "www.zohoapis.eu",
  "www.zohoapis.in",
  "www.zohoapis.com.au",
  "www.zohoapis.jp",
  "www.zohoapis.ca",
  "www.zohoapis.sa",
  "www.zohoapis.com.cn",
];

const VALIDATE_TIMEOUT_MS = 15000;

interface ConfigReader {
  getOptional: <T = unknown>(key: string) => T | undefined;
}

interface AuthReader {
  get: () => { methodId: string; credentials: Record<string, unknown> } | null;
}

export interface Connection {
  apiDomain: string;
  accessToken: string;
}

const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

/**
 * `https://www.zohoapis.<dc>` from the token response's `api_domain`, or null
 * for anything that is not one of Zoho's API hosts.
 */
export function apiDomainOf(raw: unknown): string | null {
  const value = text(raw).toLowerCase();
  if (!value) return null;
  let url: URL;
  try {
    url = new URL(/^https?:\/\//.test(value) ? value : `https://${value}`);
  } catch {
    return null;
  }
  if (url.username || url.password || url.port) return null;
  return API_HOSTS.includes(url.hostname) ? `https://${url.hostname}` : null;
}

/**
 * The connection the tools use, or a sentence saying what is missing. OAuth
 * credentials are read from the connected account first and from the config
 * map second (core merges them into both).
 */
export function readConnection(
  config: ConfigReader,
  auth: AuthReader,
): Connection | { missing: string } {
  const credentials = auth.get()?.credentials ?? {};
  const accessToken = text(credentials.accessToken ?? config.getOptional("accessToken"));
  if (!accessToken) {
    return { missing: "Zoho CRM is not connected yet. Click Connect in the plugin settings." };
  }
  const apiDomain = apiDomainOf(credentials.api_domain ?? config.getOptional("api_domain"));
  if (!apiDomain) {
    return {
      missing: "The Zoho CRM connection did not report a known data center. Connect again.",
    };
  }
  return { apiDomain, accessToken };
}

/**
 * Check the connection against GET /crm/v8/org, which any connected account can
 * read. Returns the CRM's company name, or throws a message the merchant can act on.
 */
export async function checkConnection(
  connection: Connection,
  fetchImpl: typeof fetch = fetch,
): Promise<string | null> {
  let response: Response;
  try {
    response = await fetchImpl(`${connection.apiDomain}/crm/v8/org`, {
      headers: {
        Authorization: `Zoho-oauthtoken ${connection.accessToken}`,
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(VALIDATE_TIMEOUT_MS),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Could not reach Zoho CRM at ${connection.apiDomain}: ${message}`);
  }

  if (response.ok) {
    const body = (await response.json().catch(() => null)) as {
      org?: Array<{ company_name?: string }>;
    } | null;
    return body?.org?.[0]?.company_name || null;
  }
  if (response.status === 401) {
    throw new Error(
      "Zoho CRM rejected the connection. Connect again and approve all requested permissions.",
    );
  }
  if (response.status === 403) {
    throw new Error(
      "The Zoho user who connected cannot read this CRM's organization. Connect with a Zoho CRM " +
        "user who has access to Leads, Contacts and Deals.",
    );
  }
  if (response.status === 429) {
    throw new Error("Zoho CRM is limiting requests for this account. Try again in a minute.");
  }
  throw new Error(`Zoho CRM answered with status ${response.status}. Try again later.`);
}
