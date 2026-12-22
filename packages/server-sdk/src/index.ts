/**
 * @hay-chat/server-sdk — Server-side SDK for attaching context and secrets to Hay conversations.
 *
 * Usage:
 *   import { Hay } from "@hay-chat/server-sdk";
 *   const hay = new Hay({ apiKey: "hay_sk_...", organizationId: "...", baseUrl: "https://hay.example.com" });
 *   await hay.conversations.addSecrets(conversationId, { auth: "user-token" });
 *   await hay.conversations.addContext(conversationId, { plan: "pro" });
 *   await hay.customers.addContext("ext_user_123", { name: "Alice", plan: "enterprise" });
 */

export interface HayConfig {
  apiKey: string;
  organizationId: string;
  /** Your Hay server URL: the `baseUrl` in the snippet under Channels > Webchat > Install. */
  baseUrl: string;
}

const REQUEST_TIMEOUT_MS = 30_000;

/** The API key travels with every call, so the server must be https (plain http only on this machine). */
function assertSecureBaseUrl(baseUrl: string): void {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new Error("[Hay SDK] baseUrl is not a valid URL");
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) {
    throw new Error("[Hay SDK] baseUrl must use https");
  }
}

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

async function callEndpoint(
  baseUrl: string,
  apiKey: string,
  organizationId: string,
  path: string,
  body: Record<string, unknown>,
): Promise<void> {
  const res = await fetch(`${baseUrl}/v1/${path}`, {
    method: "POST",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
      "X-Organization-Id": organizationId,
    },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const text = await res.text().catch(() => "(no body)");
    throw new Error(`[Hay SDK] ${path} failed (${res.status}): ${text}`);
  }
}

export class Hay {
  private baseUrl: string;
  private apiKey: string;
  private organizationId: string;

  constructor({ apiKey, organizationId, baseUrl }: HayConfig) {
    if (!apiKey || !organizationId || !baseUrl) {
      throw new Error("[Hay SDK] apiKey, organizationId and baseUrl are required");
    }
    assertSecureBaseUrl(baseUrl);
    this.apiKey = apiKey;
    this.organizationId = organizationId;
    this.baseUrl = baseUrl.replace(/\/$/, "");
  }

  conversations = {
    /**
     * Attach secrets to a conversation. Secrets are stored ephemerally in Redis
     * and are never sent to the LLM — they are injected into MCP tool calls only.
     */
    addSecrets: (conversationId: string, secrets: Record<string, string>): Promise<void> => {
      return callEndpoint(
        this.baseUrl,
        this.apiKey,
        this.organizationId,
        "conversations.addSecrets",
        {
          id: conversationId,
          secrets,
        },
      );
    },

    /**
     * Merge public context into a conversation. Context is stored in the database
     * and injected into the AI prompt on every turn.
     */
    addContext: (conversationId: string, context: Record<string, JsonValue>): Promise<void> => {
      return callEndpoint(
        this.baseUrl,
        this.apiKey,
        this.organizationId,
        "conversations.addContext",
        {
          id: conversationId,
          context,
        },
      );
    },
  };

  customers = {
    /**
     * Merge persistent public context into a customer by their external ID.
     * Context is loaded automatically on every new conversation for that customer.
     */
    addContext: (externalId: string, context: Record<string, JsonValue>): Promise<void> => {
      return callEndpoint(this.baseUrl, this.apiKey, this.organizationId, "customers.addContext", {
        externalId,
        context,
      });
    },
  };
}
