/**
 * Freshdesk connection helpers for the plugin worker (auth check and hand-off
 * tickets). The MCP server in ../mcp has its own client with retries.
 *
 * Auth: HTTP Basic with the agent's API key as username and "X" as password,
 * against https://<subdomain>.freshdesk.com/api/v2.
 * Docs: https://developers.freshdesk.com/api/#authentication
 */

export interface FreshdeskCredentials {
  subdomain: string;
  apiKey: string;
}

type Fetch = typeof fetch;
export type Json = Record<string, unknown>;

/**
 * "acme", "acme.freshdesk.com" or "https://acme.freshdesk.com/a/tickets" → "acme".
 * Null when the value is not a Freshdesk subdomain.
 */
export function normalizeSubdomain(value: string | undefined): string | null {
  const raw = (value ?? "").trim().toLowerCase();
  if (!raw) return null;
  let host = raw;
  try {
    host = new URL(/^[a-z]+:\/\//.test(raw) ? raw : `https://${raw}`).hostname;
  } catch {
    return null;
  }
  const label = host.endsWith(".freshdesk.com") ? host.slice(0, -".freshdesk.com".length) : host;
  return /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(label) ? label : null;
}

export class FreshdeskError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** The human part of a Freshdesk error body: `{ description, errors: [{ field, message }] }`. */
function errorText(raw: string, status: number): string {
  try {
    const parsed = JSON.parse(raw) as {
      description?: unknown;
      message?: unknown;
      errors?: { field?: unknown; message?: unknown }[];
    };
    const parts = [
      typeof parsed.description === "string" ? parsed.description : null,
      typeof parsed.message === "string" ? parsed.message : null,
      ...(Array.isArray(parsed.errors)
        ? parsed.errors.map((e) => [e.field, e.message].filter(Boolean).join(": "))
        : []),
    ].filter((part): part is string => Boolean(part));
    if (parts.length) return parts.join(" — ");
  } catch {
    // not JSON
  }
  return raw.slice(0, 300) || `HTTP ${status}`;
}

export async function freshdesk(
  creds: FreshdeskCredentials,
  method: "GET" | "POST",
  path: string,
  body?: unknown,
  fetchImpl: Fetch = fetch,
): Promise<unknown> {
  const auth = Buffer.from(`${creds.apiKey}:X`).toString("base64");
  const response = await fetchImpl(`https://${creds.subdomain}.freshdesk.com/api/v2${path}`, {
    method,
    headers: {
      Authorization: `Basic ${auth}`,
      Accept: "application/json",
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30000),
  });
  const text = await response.text().catch(() => "");
  if (!response.ok) throw new FreshdeskError(response.status, errorText(text, response.status));
  return text ? (JSON.parse(text) as unknown) : null;
}

/**
 * Check the credentials with a real round-trip (the agent the key belongs to)
 * and return a user-facing error message, or null when they work.
 * Docs: https://developers.freshdesk.com/api/#agents ("Currently Authenticated Agent")
 */
export async function checkCredentials(
  creds: FreshdeskCredentials,
  fetchImpl: Fetch = fetch,
): Promise<string | null> {
  try {
    await freshdesk(creds, "GET", "/agents/me", undefined, fetchImpl);
    return null;
  } catch (error) {
    if (error instanceof FreshdeskError) {
      if (error.status === 401) {
        return "Freshdesk rejected the API key. Copy it again from your Freshdesk profile settings.";
      }
      if (error.status === 403) {
        return (
          "Freshdesk refused access for this API key (the agent may be deactivated or the " +
          "account suspended)."
        );
      }
      if (error.status === 404) {
        return `No Freshdesk helpdesk answers at ${creds.subdomain}.freshdesk.com. Check the subdomain.`;
      }
      return `Freshdesk answered with status ${error.status}: ${error.message}`;
    }
    const message = error instanceof Error ? error.message : String(error);
    return `Could not reach ${creds.subdomain}.freshdesk.com: ${message}`;
  }
}
