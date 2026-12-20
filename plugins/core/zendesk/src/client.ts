/**
 * The one way this plugin's worker calls the Zendesk API (hand-off tickets and
 * the channel). The MCP server in `mcp/` has its own client.
 */

export interface ZendeskCredentials {
  subdomain: string;
  email: string;
  apiToken: string;
}

const SUBDOMAIN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const REQUEST_TIMEOUT_MS = 15_000;

export type Fetch = typeof fetch;
export type Json = Record<string, unknown>;

export class ZendeskError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** Seconds Zendesk asked us to wait (429), when it said. */
    readonly retryAfter?: number,
  ) {
    super(message);
  }
}

export async function zendesk(
  creds: ZendeskCredentials,
  fetchImpl: Fetch,
  method: "GET" | "POST" | "PUT" | "DELETE",
  path: string,
  body?: unknown,
): Promise<Json> {
  // The subdomain is one DNS label; anything else would change the host.
  if (!SUBDOMAIN.test(creds.subdomain))
    throw new ZendeskError(400, "Zendesk subdomain is not valid");
  const auth = Buffer.from(`${creds.email}/token:${creds.apiToken}`).toString("base64");
  const response = await fetchImpl(`https://${creds.subdomain}.zendesk.com/api/v2${path}`, {
    method,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    headers: { Authorization: `Basic ${auth}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    const retryAfter = Number(response.headers.get("retry-after"));
    throw new ZendeskError(
      response.status,
      text.slice(0, 500) || response.statusText,
      Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : undefined,
    );
  }
  // DELETE answers 204 with no body.
  if (response.status === 204) return {};
  const text = await response.text();
  return text ? (JSON.parse(text) as Json) : {};
}

export function list(value: unknown): Json[] {
  return Array.isArray(value) ? (value as Json[]) : [];
}
