/**
 * Zoho Desk connection: OAuth2 endpoints and scopes, the data-center mapping,
 * a small request helper for the worker (connection test and hand-off
 * tickets), and the connection test. The MCP server in ../mcp has its own
 * client with retries.
 *
 * Zoho runs separate data centers. The OAuth token response carries
 * `api_domain` (e.g. https://www.zohoapis.eu), which names the account's data
 * center; core keeps it in the connection's credentials. Zoho Desk is served
 * from its own host per data center (desk.zoho.eu, desk.zohocloud.ca, ...), so
 * the plugin maps the data center named by `api_domain` onto that host and
 * accepts nothing else.
 *
 * Authorization starts at accounts.zoho.com, which sends users of other data
 * centers on to their own accounts server (with Multi-DC enabled on the client)
 * and names that server on the callback (`accounts-server`). Core exchanges the
 * code and refreshes the token there, on the token URL's path, and only on an
 * accounts server listed in the manifest's `oauthHosts`.
 *
 * The token is bound to one Zoho Desk organization (portal) at consent time,
 * so the `orgId` header is optional; it is sent when the merchant set it.
 *
 * @see https://desk.zoho.com/DeskAPIDocument (Getting Started, OAuth scopes,
 *      "API Endpoints by Data Center", "Organization Binding", Errors)
 * @see https://www.zoho.com/accounts/protocol/oauth/multi-dc.html
 */

export const ACCOUNTS_URL = "https://accounts.zoho.com";
export const AUTHORIZATION_URL = `${ACCOUNTS_URL}/oauth/v2/auth`;
export const TOKEN_URL = `${ACCOUNTS_URL}/oauth/v2/token`;
/** Callback query parameter carrying the account's accounts server (Multi-DC). */
export const ACCOUNTS_SERVER_CALLBACK_PARAM = "accounts-server";

/**
 * What the tools and hand-off tickets need, and nothing more: read and search
 * tickets, contacts and articles; create tickets (with a new contact when the
 * customer has none); reply, comment and update tickets; read departments and
 * the department's support email address (the reply's From).
 */
export const OAUTH_SCOPES = [
  "Desk.tickets.READ",
  "Desk.tickets.CREATE",
  "Desk.tickets.UPDATE",
  "Desk.contacts.READ",
  "Desk.contacts.CREATE",
  "Desk.basic.READ",
  "Desk.search.READ",
  "Desk.articles.READ",
  "Desk.channels.email.READ",
];

interface DataCenter {
  /** Zoho Desk's host in this data center. */
  desk: string;
  /** Hosts `api_domain` may name for this data center. */
  apiHosts: string[];
}

/**
 * Data centers Zoho Desk documents, except China (a separate Zoho with its
 * own developer console) and the UK (no Zoho Desk host documented).
 */
const DATA_CENTERS: DataCenter[] = [
  { desk: "desk.zoho.com", apiHosts: ["www.zohoapis.com", "zohoapis.com", "api.zoho.com"] },
  { desk: "desk.zoho.eu", apiHosts: ["www.zohoapis.eu", "zohoapis.eu", "api.zoho.eu"] },
  { desk: "desk.zoho.in", apiHosts: ["www.zohoapis.in", "zohoapis.in", "api.zoho.in"] },
  {
    desk: "desk.zoho.com.au",
    apiHosts: ["www.zohoapis.com.au", "zohoapis.com.au", "api.zoho.com.au"],
  },
  { desk: "desk.zoho.jp", apiHosts: ["www.zohoapis.jp", "zohoapis.jp", "api.zoho.jp"] },
  {
    desk: "desk.zohocloud.ca",
    apiHosts: ["www.zohoapis.ca", "zohoapis.ca", "api.zohocloud.ca"],
  },
  { desk: "desk.zoho.sa", apiHosts: ["www.zohoapis.sa", "zohoapis.sa", "api.zoho.sa"] },
  { desk: "desk.zoho.sg", apiHosts: ["www.zohoapis.sg", "zohoapis.sg", "api.zoho.sg"] },
  { desk: "desk.zoho.ae", apiHosts: ["www.zohoapis.ae", "zohoapis.ae", "api.zoho.ae"] },
];

/** Zoho Desk hosts (also the manifest's network.egress and credential hosts). */
export const DESK_HOSTS = DATA_CENTERS.map((dc) => dc.desk);

const VALIDATE_TIMEOUT_MS = 15000;
const REQUEST_TIMEOUT_MS = 30000;

interface ConfigReader {
  getOptional: <T = unknown>(key: string) => T | undefined;
}

interface AuthReader {
  get: () => { methodId: string; credentials: Record<string, unknown> } | null;
}

export interface Connection {
  /** e.g. https://desk.zoho.eu */
  deskUrl: string;
  accessToken: string;
  /** Sent as the `orgId` header when set. */
  orgId?: string;
}

export type Json = Record<string, unknown>;

const text = (value: unknown): string =>
  typeof value === "string" ? value.trim() : typeof value === "number" ? String(value) : "";

/**
 * `https://desk.zoho.<dc>` for the data center the token response's
 * `api_domain` names (or a Zoho Desk host itself); null for anything else.
 */
export function deskUrlOf(raw: unknown): string | null {
  const value = text(raw).toLowerCase();
  if (!value) return null;
  let url: URL;
  try {
    url = new URL(/^https?:\/\//.test(value) ? value : `https://${value}`);
  } catch {
    return null;
  }
  if (url.username || url.password || url.port) return null;
  const dc = DATA_CENTERS.find(
    (candidate) => candidate.desk === url.hostname || candidate.apiHosts.includes(url.hostname),
  );
  return dc ? `https://${dc.desk}` : null;
}

/** A Zoho Desk organization id is a number; anything else is ignored. */
export function orgIdOf(raw: unknown): string | undefined {
  const value = text(raw);
  return /^\d{1,20}$/.test(value) ? value : undefined;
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
    return { missing: "Zoho Desk is not connected yet. Click Connect in the plugin settings." };
  }
  const deskUrl = deskUrlOf(credentials.api_domain ?? config.getOptional("api_domain"));
  if (!deskUrl) {
    return {
      missing:
        "The Zoho Desk connection did not report a data center Zoho Desk runs in. Connect again.",
    };
  }
  const orgId = orgIdOf(config.getOptional("orgId"));
  return orgId ? { deskUrl, accessToken, orgId } : { deskUrl, accessToken };
}

export class ZohoDeskError extends Error {
  constructor(
    readonly status: number,
    readonly errorCode: string | undefined,
    message: string,
  ) {
    super(message);
  }
}

/** The human part of a Zoho Desk error body: `{ errorCode, message, errors: [{ fieldName, errorType }] }`. */
function errorOf(raw: string, status: number): { code?: string; message: string } {
  try {
    const parsed = JSON.parse(raw) as {
      errorCode?: unknown;
      message?: unknown;
      errors?: { fieldName?: unknown; errorType?: unknown; errorMessage?: unknown }[];
    };
    const fields = Array.isArray(parsed.errors)
      ? parsed.errors
          .map((e) =>
            [e.fieldName, e.errorType, e.errorMessage].filter((p) => typeof p === "string").join(" "),
          )
          .filter(Boolean)
      : [];
    const message = [typeof parsed.message === "string" ? parsed.message : null, ...fields]
      .filter(Boolean)
      .join(" — ");
    return {
      code: typeof parsed.errorCode === "string" ? parsed.errorCode : undefined,
      message: message || `HTTP ${status}`,
    };
  } catch {
    return { message: raw.slice(0, 300) || `HTTP ${status}` };
  }
}

/** One Zoho Desk API call from the worker. Returns the parsed body (null for 204). */
export async function desk(
  connection: Connection,
  method: "GET" | "POST",
  path: string,
  body?: unknown,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<unknown> {
  const response = await fetchImpl(`${connection.deskUrl}/api/v1${path}`, {
    method,
    headers: {
      Authorization: `Zoho-oauthtoken ${connection.accessToken}`,
      Accept: "application/json",
      ...(connection.orgId ? { orgId: connection.orgId } : {}),
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (response.status === 204) return null;
  const raw = await response.text().catch(() => "");
  if (!response.ok) {
    const { code, message } = errorOf(raw, response.status);
    throw new ZohoDeskError(response.status, code, message);
  }
  return raw ? (JSON.parse(raw) as unknown) : null;
}

/**
 * Check the connection with GET /api/v1/myinfo (the agent who connected).
 * Returns that agent's name, or throws a message the merchant can act on.
 */
export async function checkConnection(
  connection: Connection,
  fetchImpl: typeof fetch = fetch,
): Promise<string | null> {
  try {
    const me = (await desk(
      connection,
      "GET",
      "/myinfo",
      undefined,
      fetchImpl,
      VALIDATE_TIMEOUT_MS,
    )) as Json | null;
    const name = [me?.firstName, me?.lastName].filter((p) => typeof p === "string" && p).join(" ");
    return name || (typeof me?.emailId === "string" ? me.emailId : null);
  } catch (error) {
    if (!(error instanceof ZohoDeskError)) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Could not reach Zoho Desk at ${connection.deskUrl}: ${message}`);
    }
    if (error.errorCode === "OAUTH_ORG_MISMATCH") {
      throw new Error(
        "The Zoho Desk organization ID in the settings is not the portal you connected. " +
          "Clear it, or connect again and pick that portal.",
      );
    }
    if (error.status === 401) {
      throw new Error(
        "Zoho Desk rejected the connection. Connect again and approve all requested permissions.",
      );
    }
    if (error.status === 403) {
      throw new Error(
        "The Zoho user who connected cannot use this Zoho Desk portal. Connect with an agent " +
          "who can see tickets, contacts and the knowledge base.",
      );
    }
    if (error.status === 429) {
      throw new Error("Zoho Desk is limiting requests for this portal. Try again in a minute.");
    }
    throw new Error(`Zoho Desk answered with status ${error.status}. Try again later.`);
  }
}
