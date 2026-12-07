/**
 * Movidesk connection helpers for the plugin worker (auth check, the agent
 * Hay.chat writes as, and hand-off tickets). The MCP server in ../mcp has its
 * own client with retries.
 *
 * Auth: the account's API key as the `token` query parameter, against
 * https://api.movidesk.com/public/v1. The key is in the URL, so nothing built
 * from a request (URL, error text) leaves this file without `redact`.
 * Docs: https://atendimento.movidesk.com/kb/article/256/movidesk-ticket-api
 *       https://atendimento.movidesk.com/kb/en/article/189/movidesk-api-people
 */

export const BASE_URL = "https://api.movidesk.com/public/v1";

/** Person `profileType`: 1 agent, 2 client, 3 agent and client. */
export const PROFILE_AGENT = 1;
export const PROFILE_CLIENT = 2;
/** Person `personType`: 1 person. */
export const PERSON = 1;

export interface MovideskCredentials {
  token: string;
  /** Email of the Movidesk agent Hay.chat writes tickets and actions as. */
  agentEmail: string;
}

/** Credentials plus the agent's person id, resolved once per worker start. */
export interface MovideskConnection {
  token: string;
  agentId: string;
}

type Fetch = typeof fetch;
export type Json = Record<string, unknown>;

/** Remove the API key (and any `token=` query value) from text. */
export function redact(text: string, token: string): string {
  const withoutToken = token ? text.split(token).join("[redacted]") : text;
  return withoutToken.replace(/token=[^&\s"']*/gi, "token=[redacted]");
}

export class MovideskError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** The readable part of an error body (the docs define no format), without the key. */
function errorText(raw: string, status: number, token: string): string {
  let text = raw.trim();
  try {
    const parsed = JSON.parse(text) as unknown;
    if (typeof parsed === "string") text = parsed;
    else if (parsed && typeof parsed === "object") {
      const record = parsed as Json;
      const parts = [record.message, record.Message, record.error, record.title].filter(
        (part): part is string => typeof part === "string" && part.length > 0,
      );
      if (parts.length) text = parts.join(" — ");
    }
  } catch {
    // not JSON
  }
  return redact(text, token).slice(0, 300) || `HTTP ${status}`;
}

export async function movidesk(
  token: string,
  method: "GET" | "POST",
  path: string,
  options: { query?: Record<string, string>; body?: unknown } = {},
  fetchImpl: Fetch = fetch,
): Promise<unknown> {
  const url = new URL(`${BASE_URL}${path}`);
  url.searchParams.set("token", token);
  for (const [key, value] of Object.entries(options.query ?? {})) url.searchParams.set(key, value);

  let response: Response;
  try {
    response = await fetchImpl(url, {
      method,
      headers: {
        Accept: "application/json",
        ...(options.body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: AbortSignal.timeout(30000),
    });
  } catch (error) {
    // The error's class only: a fetch error's message or cause can quote the URL.
    throw new MovideskError(0, error instanceof Error ? error.name : "Error");
  }
  const text = await response.text().catch(() => "");
  if (!response.ok) {
    throw new MovideskError(response.status, errorText(text, response.status, token));
  }
  if (!text.trim()) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text.trim();
  }
}

/** An OData string literal: single quotes doubled. */
export const odataString = (value: string): string => `'${value.replace(/'/g, "''")}'`;

/**
 * People with this email. Docs filter example:
 * `$filter=Emails/any(e: e/email eq 'email@movidesk.com')`.
 */
export async function findPeopleByEmail(
  token: string,
  email: string,
  fetchImpl: Fetch = fetch,
): Promise<Json[]> {
  const res = await movidesk(
    token,
    "GET",
    "/persons",
    { query: { $filter: `Emails/any(e: e/email eq ${odataString(email)})`, $top: "10" } },
    fetchImpl,
  );
  return Array.isArray(res) ? (res as Json[]) : [];
}

/**
 * Check the key with a real round-trip and find the agent Hay.chat writes as.
 * Returns the agent's person id, or a user-facing error message.
 */
export async function resolveAgent(
  creds: MovideskCredentials,
  fetchImpl: Fetch = fetch,
): Promise<{ agentId: string } | { problem: string }> {
  try {
    const people = await findPeopleByEmail(creds.token, creds.agentEmail, fetchImpl);
    const agents = people.filter((p) => p.profileType !== PROFILE_CLIENT && p.id !== undefined);
    if (agents.length === 1) return { agentId: String(agents[0].id) };
    if (!agents.length) {
      return {
        problem:
          `No Movidesk agent has the email ${creds.agentEmail}. Use the email of the agent ` +
          "Hay.chat should reply as (Configurações → Pessoas).",
      };
    }
    return {
      problem: `More than one Movidesk agent has the email ${creds.agentEmail}. Use a unique one.`,
    };
  } catch (error) {
    if (error instanceof MovideskError) {
      if (error.status === 401 || error.status === 403) {
        return {
          problem:
            "Movidesk rejected the API key. Copy it again from Configurações → Conta → " +
            "Parâmetros → Ambiente (generating a new key disables the old one).",
        };
      }
      if (error.status === 429) {
        return {
          problem: "Movidesk is rate limiting this account. Wait a minute and try again.",
        };
      }
      if (error.status === 0) return { problem: "Could not reach api.movidesk.com." };
      return { problem: `Movidesk answered with status ${error.status}: ${error.message}` };
    }
    return { problem: "Could not reach api.movidesk.com." };
  }
}
